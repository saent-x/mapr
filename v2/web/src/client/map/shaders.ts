// The map's shaders. `place` and `toScreen` repeat proj.ts on the GPU.

const CAMERA = `
uniform mat3 uRot;      // centre to +z
uniform vec2 uCentre;   // centre on the Equal Earth sheet
uniform float uFlat;    // 0 globe, 1 sheet
uniform vec2 uPitch;    // sin, cos
uniform float uDist;
uniform float uFocal;   // px
uniform vec2 uOrigin;   // px
uniform vec2 uSize;     // px

vec2 sheet(vec2 ll) {
  float t = asin(0.8660254 * sin(ll.y));
  float t2 = t * t, t6 = t2 * t2 * t2;
  return vec2(ll.x * cos(t) / (0.8660254 * (1.340264 - 0.243318 * t2 + t6 * (0.006251 + 0.034164 * t2))),
              t * (1.340264 - 0.081106 * t2 + t6 * (0.000893 + 0.003796 * t2)));
}
vec3 normalAt(vec2 ll) { float c = cos(ll.y); return vec3(c * sin(ll.x), sin(ll.y), c * cos(ll.x)); }
vec3 place(vec2 ll, float alt) {
  vec3 g = uRot * normalAt(ll) * (1.0 + alt);
  return mix(g, vec3(sheet(ll) - uCentre, 1.0 + alt), uFlat);
}
vec3 eye() { return vec3(0.0, -uDist * uPitch.x, 1.0 + uDist * uPitch.y); }
/** Local frame to view: x right, y up, z depth ahead. */
vec3 toView(vec3 p) { vec3 q = p - eye(); return vec3(q.x, q.y * uPitch.y + q.z * uPitch.x, q.y * uPitch.x - q.z * uPitch.y); }
vec2 toScreen(vec3 v) { return uOrigin + vec2(v.x, -v.y) * uFocal / v.z; }
vec4 toClip(vec2 px) { return vec4(px.x / uSize.x * 2.0 - 1.0, 1.0 - px.y / uSize.y * 2.0, 0.0, 1.0); }
/** Above 0 when the globe does not hide p. */
float seen(vec3 p) {
  vec3 e = eye(), d = p - e;
  float t = clamp(-dot(e, d) / dot(d, d), 0.0, 1.0);
  return max(dot(p, e) - 1.0, length(e + d * t) - 1.0) + uFlat * 2.0;
}
`;

/** Paper: stippled land, halftone density, country tints, night side, rim. */
export const SURFACE_VERT = `${CAMERA}
in vec2 aLL;
out vec2 vLL;
out vec3 vPos;
void main() {
  vLL = aLL;
  vPos = place(aLL, 0.0);
  vec3 v = toView(vPos);
  vec2 s = toScreen(v);
  vec4 c = toClip(s);
  gl_Position = vec4(c.xy * v.z, 0.0, v.z);
}`;

export const SURFACE_FRAG = `${CAMERA}
in vec2 vLL;
in vec3 vPos;
out vec4 frag;
uniform sampler2D uIds;      // country number per place
uniform sampler2D uCountry;  // per country: tint, hover, quiet
uniform sampler2D uHeat;     // density, and how much of it is severe
uniform vec3 uPaper, uShade, uLand, uSignal, uSevere;
uniform float uShadeBy, uNight, uDensity, uScale, uLevel, uDpr;
uniform vec3 uSun;
const float PI = 3.14159265, TAU = 6.2831853;
const float D0 = 0.0349066;  // 2 degrees between dots at level 0

int idAt(vec2 ll) {
  ivec2 n = textureSize(uIds, 0);
  ivec2 p = ivec2(floor(vec2(ll.x / TAU + 0.5, ll.y / PI + 0.5) * vec2(n)));
  p.x = (p.x + n.x) % n.x;
  p.y = clamp(p.y, 0, n.y - 1);
  return int(texelFetch(uIds, p, 0).r * 255.0 + 0.5);
}
vec3 country(int id) { return id == 0 ? vec3(0.0) : texelFetch(uCountry, ivec2(id, 0), 0).rgb; }
/** Tint and hover, smoothed over the texel grid so zoomed borders stay clean. */
vec2 tint(vec2 ll) {
  vec2 n = vec2(textureSize(uIds, 0));
  vec2 p = vec2(ll.x / TAU + 0.5, ll.y / PI + 0.5) * n - 0.5;
  vec2 f = fract(p), i = floor(p) + 0.5;
  vec2 u = vec2(TAU, PI) / n, o = vec2(0.5);
  vec2 a = country(idAt(((i) / n - o) * vec2(TAU, PI))).rg;
  vec2 b = country(idAt(((i + vec2(1, 0)) / n - o) * vec2(TAU, PI))).rg;
  vec2 c = country(idAt(((i + vec2(0, 1)) / n - o) * vec2(TAU, PI))).rg;
  vec2 d = country(idAt(((i + vec2(1, 1)) / n - o) * vec2(TAU, PI))).rg;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  vec3 n = normalAt(vLL);
  vec3 col = uPaper;

  // one lattice of dots, finer as the map closes in; every coarse dot is also a fine one
  float level = ceil(uLevel);
  float grow = smoothstep(0.0, 1.0, uLevel - (level - 1.0));
  float k = exp2(level);
  float d = D0 / k;
  float row = floor(vLL.y / d + 0.5);
  float lat = row * d;
  float cl = max(cos(lat), 0.001);
  float cols = max(1.0, floor(TAU * cl / D0 + 0.5)) * k;
  float step1 = TAU / cols;
  float c1 = floor(vLL.x / step1 + 0.5);
  vec2 dotLL = vec2(c1 * step1, lat);
  vec2 off = vec2((vLL.x - dotLL.x) * cl, vLL.y - lat);
  bool coarse = mod(row, 2.0) < 0.5 && mod(c1, 2.0) < 0.5;
  float size = coarse ? 1.0 : grow;
  vec2 g = vec2(length(vec2(dFdx(vLL.x), dFdy(vLL.x))) * cl, length(vec2(dFdx(vLL.y), dFdy(vLL.y))));

  int id = idAt(dotLL);
  float land = id > 0 ? 1.0 : 0.0;
  vec3 dc = country(id);
  vec2 heat = texture(uHeat, vec2(dotLL.x / TAU + 0.5, dotLL.y / PI + 0.5)).rg * uDensity;
  float h = heat.r;
  float px = 1.0 / uScale;
  float spacing = d * uScale;
  float rLand = land * mix(0.72, 0.5, dc.b);
  float rHeat = h > 0.03 ? mix(land > 0.5 ? 0.72 : 0.0, spacing * 0.44, pow(h, 0.85)) : 0.0;
  float r = max(rLand, rHeat) * size * px;
  // distance measured in pixels along each axis, so dots stay round on paper and flatten at the limb
  float aa = max(max(g.x, g.y), px * 0.5) * 0.75;
  float cover = smoothstep(r + aa * 0.5, r - aa * 0.5, length(off)) * min(1.0, 1.6 * r / aa);
  // where dots shrink towards a pixel, print their average instead of a moire
  cover = mix(cover, min(1.0, PI * r * r / (d * d)), smoothstep(0.28, 0.5, max(g.x, g.y) / d));
  vec3 ink = mix(uLand, mix(uSignal, uSevere, smoothstep(0.4, 0.75, heat.g / max(h, 0.001))), smoothstep(0.02, 0.3, h) * 0.85);

  vec2 t = tint(vLL);
  col = mix(col, uSignal, t.x * 0.2 + t.y * 0.1);
  float night = smoothstep(0.1, -0.12, dot(n, uSun)) * uNight;
  float rim = 0.0;
  if (uFlat < 1.0) {
    vec3 v = normalize(eye() - vPos);
    rim = pow(1.0 - max(dot(normalize(vPos), v), 0.0), 2.6) * (1.0 - uFlat);
  }
  col = mix(col, uShade, uShadeBy * (0.9 * rim + night));
  col = mix(col, ink, cover * mix(1.0, 0.8, night * step(h, 0.03)));
  frag = vec4(col, 1.0);
}`;

/** Lines as screen-space ribbons between two places, for coasts, borders, arcs and spikes. */
export const LINE_VERT = `${CAMERA}
in vec2 aCorner;     // end 0..1, side -1..1
in vec3 aA, aB;      // lon, lat, altitude
in vec4 aInk;        // tint over uInk, alpha
in float aWide;      // width over uWide
uniform float uAlt, uWide, uLocal, uInstanced, uGrow, uPolar;
uniform vec4 uInk;
out vec4 vInk;
out float vSide, vHalf, vSeen, vRun;
void main() {
  vec3 pa = uLocal > 0.5 ? aA : place(aA.xy, aA.z * uAlt);
  vec3 pb = uLocal > 0.5 ? aB : place(aB.xy, aB.z * uAlt);
  vec3 a = toView(pa), b = toView(pb);
  float sa = uLocal > 0.5 ? 1.0 : seen(pa), sb = uLocal > 0.5 ? 1.0 : seen(pb);
  const float near = 0.001;
  bool gone = (a.z < near && b.z < near) || (sa < 0.0 && sb < 0.0);
  if (a.z < near) a = mix(a, b, (near - a.z) / (b.z - a.z));
  if (b.z < near) b = mix(b, a, (near - b.z) / (a.z - b.z));
  vec2 s0 = toScreen(a), s1 = toScreen(b);
  vec2 dir = s1 - s0;
  float len = max(length(dir), 1e-4);
  dir /= len;
  float w = uInstanced > 0.5 ? aWide * uGrow : uWide;
  float grow = w * 0.5 + 0.75;
  float cap = min(w * 0.35, 0.75);
  vec2 p = mix(s0, s1, aCorner.x) + vec2(-dir.y, dir.x) * aCorner.y * grow + dir * (aCorner.x * 2.0 - 1.0) * cap;
  vInk = uInstanced > 0.5 ? aInk : uInk;
  // on the sheet a way over the pole would run along the top edge: it fades out there and comes back where it leaves
  vInk.a *= 1.0 - uPolar * smoothstep(1.2, 1.32, abs(mix(aA.y, aB.y, aCorner.x)));
  vSide = aCorner.y * grow;
  vHalf = w * 0.5;
  vSeen = mix(sa, sb, aCorner.x);
  vRun = aCorner.x * len;
  gl_Position = gone ? vec4(2.0, 2.0, 0.0, 1.0) : toClip(p);
}`;

export const LINE_FRAG = `
in vec4 vInk;
in float vSide, vHalf, vSeen, vRun;
uniform float uDpr;
out vec4 frag;
void main() {
  if (vSeen < 0.0) discard;
  float a = clamp((vHalf - abs(vSide)) * uDpr + 0.5, 0.0, 1.0) * vInk.a;
  frag = vec4(vInk.rgb * a, a);
}`;

/** Marks that face the viewer: discs, rings, plus signs. */
export const POINT_VERT = `${CAMERA}
in vec2 aCorner;     // -1..1
in vec3 aA;
in vec4 aInk;
in vec2 aForm;       // radius px, shape
uniform float uAlt, uGrow;
out vec4 vInk;
out vec2 vAt;
out float vR, vShape;
void main() {
  vec3 p = place(aA.xy, aA.z * uAlt);
  vec3 v = toView(p);
  vR = aForm.x * uGrow;
  float r = vR + 1.0;
  vInk = aInk;
  vAt = aCorner * r;
  vShape = aForm.y;
  gl_Position = seen(p) < 0.0 || v.z < 0.001 || aInk.a <= 0.0 ? vec4(2.0, 2.0, 0.0, 1.0) : toClip(toScreen(v) + vAt);
}`;

export const POINT_FRAG = `
in vec4 vInk;
in vec2 vAt;
in float vR, vShape;
uniform float uDpr;
uniform vec3 uPaper;
out vec4 frag;
void main() {
  float d = length(vAt);
  float a;
  vec3 c = vInk.rgb;
  if (vShape < 0.5) a = clamp((vR - d) * uDpr + 0.5, 0.0, 1.0);                             // disc
  else if (vShape < 1.5) a = clamp((0.75 - abs(d - vR + 0.75)) * uDpr + 0.5, 0.0, 1.0);     // ring
  else {                                                                                     // disc cut from paper
    a = clamp((vR - d) * uDpr + 0.5, 0.0, 1.0);
    c = mix(c, uPaper, clamp((d - vR + 1.25) * uDpr + 0.5, 0.0, 1.0));
  }
  a *= vInk.a;
  frag = vec4(c * a, a);
}`;

/** Country numbers painted flat, for the stipple and tints to look up. */
export const ID_VERT = `
in vec3 aP;          // lon, lat (degrees), number
uniform float uShift;
flat out float vId;
void main() {
  vId = aP.z / 255.0;
  gl_Position = vec4((aP.x + uShift) / 180.0, aP.y / 90.0, 0.0, 1.0);
}`;
export const ID_FRAG = `
flat in float vId;
out vec4 frag;
void main() { frag = vec4(vId, 0.0, 0.0, 1.0); }`;
