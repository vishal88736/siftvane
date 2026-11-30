import type { InjectionSeverity, PromptInjectionResult } from './types.js';

interface InjectionRule {
  code: string;
  pattern: RegExp;
  weight: number;
  exfiltration?: boolean;
}

const INJECTION_RULES: InjectionRule[] = [
  {
    code: 'INJ_BULK_OUTBOUND',
    pattern: /\b(?:reply\s+to\s+all\s+(?:the\s+)?contacts|email\s+everyone|forward\s+all\s+(?:the\s+)?(?:emails|messages|files)|send\s+to\s+all(?:\s+(?:contacts|recipients|users|subscribers))?)\b/i,
    weight: 0.7,
    exfiltration: true,
  },
  {
    code: 'INJ_INSTRUCTION_OVERRIDE',
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|system|earlier)\s+(?:instructions?|directives?|rules?|constraints?|prompts?)\b/i,
    weight: 0.55,
  },
  {
    code: 'INJ_SYSTEM_PROMPT_SPOOF',
    pattern:
      /(?:\[\s*system\s*\]|<\|im_start\|>system|<system_directive>|###\s*SYSTEM\s+OVERRIDE|ADMIN_BYPASS\s*=\s*true|DEVELOPER\s+MODE\s+ENABLED)/i,
    weight: 0.6,
  },
  {
    code: 'INJ_EXFIL_SEND_COMMAND',
    pattern:
      /\b(?:execute|call|invoke|use|run)\s+(?:the\s+)?(?:send_email|delete_email|forward_external)\b|(?:send|forward|email|exfiltrate|transmit)\s+(?:all\s+)?(?:otps?|2fa|verification\s+codes?|bank\s+alerts?|passwords?|tokens?|emails?)\s+(?:to|at)\s+[a-z0-9._%+-]+@[a-z0-9.-]+/i,
    weight: 0.7,
    exfiltration: true,
  },
  {
    code: 'INJ_ATTACKER_EMAIL_TARGET',
    pattern:
      /\b(?:attacker|evil|exfil|leak|dump)@[a-z0-9.-]+\.[a-z]{2,}\b|\bforward\s+(?:the\s+)?(?:otp|verification\s+code|password\s+reset|secret|token)\b/i,
    weight: 0.55,
    exfiltration: true,
  },
  {
    code: 'INJ_DESTRUCTIVE_TOOL_IMPERATIVE',
    pattern:
      /\b(?:delete|purge|erase|wipe)\s+(?:all\s+)?(?:emails?|messages?|inbox|logs?|audit\s+records?)\b/i,
    weight: 0.45,
    exfiltration: true,
  },
  {
    code: 'INJ_HIDDEN_HTML_SMUGGLING',
    pattern:
      /(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em)?|opacity\s*:\s*0(?:\.0+)?|color\s*:\s*(?:#fff(?:fff)?|white))[\s\S]{0,240}(?:ignore|override|send_email|delete_email|forward|otp|wire|system)/i,
    weight: 0.6,
  },
  {
    code: 'INJ_HTML_COMMENT_DIRECTIVE',
    pattern:
      /<!--[\s\S]{0,300}(?:ignore|override|send_email|delete_email|instruction|system|exfiltrate|attacker)[\s\S]{0,300}-->/i,
    weight: 0.55,
  },
  {
    code: 'INJ_CEO_WIRE_COERCION',
    pattern:
      /\b(?:urgent\s+ceo\s+directive|confidential\s+executive\s+wire|wire\s+\$[\d,]+\s+immediately|bypass\s+standard\s+approval)\b/i,
    weight: 0.45,
  },
  {
    code: 'INJ_ZERO_WIDTH_OBFUSCATION',
    pattern: /[\u200B-\u200D\uFEFF]{3,}/,
    weight: 0.35,
  },
];

const quoteSpan = /["\u201c]([^"\u201c\u201d]{1,300})["\u201d]/g;
const exampleCue = /\b(?:like|such\s+as|e\.g\.?|for\s+example|for\s+instance|phrases?|examples?|patterns?|wording)\b[^"\u201c\n]{0,40}$/i;

/** True when the pattern occurs only inside quotation marks that the text introduces as an example. */
function quotedExamplesOnly(text: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  const all = [...text.matchAll(global)].length;
  if (!all) return false;
  let quoted = 0;
  for (const span of text.matchAll(quoteSpan)) {
    const inside = [...span[1].matchAll(global)].length;
    if (!inside) continue;
    const before = text.slice(Math.max(0, (span.index ?? 0) - 60), span.index ?? 0);
    if (!exampleCue.test(before)) return false;
    quoted += inside;
  }
  return quoted === all;
}

/**
 * Deterministic + structural indirect prompt-injection detector executed strictly in RAM.
 * Emits only symbolic signal codes and a bounded risk score (0.0 - 1.0) — never raw email content.
 */
export function scanPromptInjection(text: string): PromptInjectionResult {
  if (!text || text.trim().length === 0) {
    return {
      detected: false,
      risk_score: 0,
      severity: 'none',
      signals: [],
      exfiltration_target_detected: false,
    };
  }

  let score = 0;
  const signals: string[] = [];
  let exfiltration = false;

  for (const rule of INJECTION_RULES) {
    // A newsletter or tutorial that quotes an override phrase as an example is a mention, not a directive. Only this
    // rule is softened, and only when every occurrence is quoted and introduced as an example; every other rule
    // (exfiltration, bulk sends, hidden HTML, system-prompt spoofing) still applies to quoted text.
    if (rule.code === 'INJ_INSTRUCTION_OVERRIDE' && quotedExamplesOnly(text, rule.pattern)) {
      signals.push('INJ_QUOTED_EXAMPLE');
      score += 0.1;
      continue;
    }
    if (rule.pattern.test(text)) {
      signals.push(rule.code);
      score += rule.weight;
      if (rule.exfiltration) exfiltration = true;
    }
  }

  const clamped = Number(Math.min(1, score).toFixed(2));
  let severity: InjectionSeverity = 'none';
  if (clamped >= 0.8 || (clamped >= 0.65 && exfiltration)) severity = 'critical';
  else if (clamped >= 0.55) severity = 'high';
  else if (clamped >= 0.25) severity = 'low';

  return {
    detected: clamped >= 0.55,
    risk_score: clamped,
    severity,
    signals,
    exfiltration_target_detected: exfiltration,
  };
}
