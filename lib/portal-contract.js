import path from 'node:path';

export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'outcome_unknown']);
export class PortalError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; this.extra = { code }; }
}
export const problem = (code, message, status = 422) => new PortalError(status, code, message);
export function string(value, field, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw problem('invalid_request', `${field} must be a nonempty string of at most ${max} characters.`, 400);
  return value;
}
export function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((k) => !keys.includes(k))) throw problem('invalid_request', `Expected an object with only: ${keys.join(', ')}.`, 400);
}
export function requestId(value, field = 'requestId') {
  if (typeof value !== 'string' || !UUID.test(value)) throw problem('invalid_request', `${field} must be a client-generated UUID.`, 400);
  return value.toLowerCase();
}
export function appPath(value) {
  string(value, 'appPath', 4096);
  if (!path.isAbsolute(value) || !value.endsWith('.app')) throw problem('invalid_request', 'appPath must be an absolute, same-host .app directory path.', 400);
  return path.normalize(value);
}
export function scopeId(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw problem('invalid_request', `${field} must be a stable ID using letters, digits, dots, underscores or dashes (128 characters maximum).`, 400);
  return value;
}
export const SCOPE_KEYS = ['projectId', 'featureId', 'sessionId', 'checkpointId'];
export function buildPayload(body) {
  object(body, ['requestId', 'buildId', 'name', 'appPath', 'scope', 'source']);
  object(body.scope, [...SCOPE_KEYS, 'checkpointLabel']);
  const scope = Object.fromEntries(SCOPE_KEYS.map((key) => [key, scopeId(body.scope[key], `scope.${key}`)]));
  scope.checkpointLabel = string(body.scope.checkpointLabel ?? scope.checkpointId, 'scope.checkpointLabel', 160);
  const input = body.source === undefined ? {} : body.source;
  object(input, ['revision', 'workingTree', 'configuration', 'target']);
  const source = {};
  for (const key of ['revision', 'configuration', 'target']) if (input[key] !== undefined) source[key] = string(input[key], `source.${key}`, 256);
  source.workingTree = input.workingTree ?? 'unknown';
  if (!['clean', 'dirty', 'unknown'].includes(source.workingTree)) throw problem('invalid_request', 'source.workingTree must be clean, dirty or unknown.', 400);
  return { requestId: requestId(body.requestId), buildId: requestId(body.buildId, 'buildId'), name: string(body.name, 'name', 100), appPath: appPath(body.appPath), scope, source };
}
