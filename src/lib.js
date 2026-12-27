import crypto from 'node:crypto';
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
export const id = p => p + '_' + crypto.randomBytes(8).toString('hex');
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const fail = (s, c, m) => { throw new ApiError(s, c, m); };

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = data => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
export const safeEqual = (a, b) => Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function sign(sub, role) {
  const body = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub, role, exp: Math.floor(Date.now() / 1000) + 7 * 86400 });
  return body + '.' + mac(body);
}
export function verify(token) {
  const [h, p, s] = token.split('.');
  if (!s || !safeEqual(s, mac(`${h}.${p}`))) fail(401, 'UNAUTHORIZED', 'Invalid or missing token');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  if (claims.exp < Date.now() / 1000) fail(401, 'UNAUTHORIZED', 'Token expired');
  return claims;
}
export const hashPassword = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
export function point(v, name = 'location') {
  const lat = v?.lat, lng = v?.lng;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    fail(400, 'VALIDATION_ERROR', `${name} needs numeric lat and lng`);
  return { lat, lng };
}
export function km(a, b) {
  const r = d => d * Math.PI / 180;
  const x = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}
