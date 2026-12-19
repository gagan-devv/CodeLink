export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED KEY]')
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*/g, '[REDACTED KEY]')
    .replace(/(?:bearer\s+|token[=:]\s*)[a-zA-Z0-9_\-.+/=]+/gi, 'token=[REDACTED]');
}
