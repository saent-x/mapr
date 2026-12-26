// Draws one frame of the map from a camera and the buffers the view fills in.
import { Instances, program, texture, type GL, type Program } from './gl';
import type { Rgb } from './ink';
import type { Camera } from './proj';
import { ID_FRAG, ID_VERT, LINE_FRAG, LINE_VERT, POINT_FRAG, POINT_VERT, SURFACE_FRAG, SURFACE_VERT } from './shaders';
import { pushLine, type World } from './world';

export interface Palette {
  surface: Rgb;
  ink: Rgb;
  ink3: Rgb;
  line: Rgb;
  land: Rgb;
  signal: Rgb;
  flash: Rgb;
  high: Rgb;
  critical: Rgb;
  /** What the night side and the rim fade towards, and how far. */
  shade: Rgb;
  shadeBy: number;
}

export interface Frame {
  palette: Palette;
  night: boolean;
  /** 0 to 1. */
  density: number;
  events: boolean;
  arcs: boolean;
  sun: [number, number, number];
  /** Turns a mark's stored height in pixels into altitude. */
  alt: number;
  /** Marks print smaller on a small map. */
  grow: number;
}

/** Heat map size: density in red, severe share in green. */
export const HEAT_W = 1024;
export const HEAT_H = 512;

/** Floats per line: a (3), b (3), colour (4), width. */
export const LINE_FLOATS = 11;
/** Floats per point: place (3), colour (4), radius, shape. */
export const POINT_FLOATS = 9;
export const DISC = 0;
export const RING = 1;
export const CUT = 2;

export class Renderer {
  private readonly gl: GL;
  private readonly surface: Program;
  private readonly line: Program;
  private readonly point: Program;
  private readonly grid: { vao: WebGLVertexArrayObject; n: number };
  private readonly ends: WebGLBuffer;
  private readonly corners: WebGLBuffer;
  private readonly ids: WebGLTexture;
  private readonly tints: WebGLTexture;
  private readonly heat: WebGLTexture;
  private readonly rules: Record<'graticule' | 'equator' | 'edge' | 'limb' | 'night' | 'hover' | 'coast' | 'borders', Instances>;
  readonly stems: Instances;
  readonly arcs: Instances;
  readonly caps: Instances;
  readonly fx: Instances;
  private dpr = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, premultipliedAlpha: true, powerPreference: 'low-power' });
    if (!gl) throw new Error('no webgl2');
    this.gl = gl;
    this.surface = program(gl, SURFACE_VERT, SURFACE_FRAG);
    this.line = program(gl, LINE_VERT, LINE_FRAG);
    this.point = program(gl, POINT_VERT, POINT_FRAG);
    this.grid = this.makeGrid();
    this.ends = this.quad([0, -1, 0, 1, 1, -1, 1, 1]);
    this.corners = this.quad([-1, -1, 1, -1, -1, 1, 1, 1]);

    this.ids = texture(gl, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(1));
    this.tints = texture(gl, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(1024));
    this.heat = texture(gl, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, HEAT_W, HEAT_H, 0, gl.RG, gl.UNSIGNED_BYTE, new Uint8Array(HEAT_W * HEAT_H * 2));

    const rule = () => this.lines(6);
    this.rules = { graticule: rule(), equator: rule(), edge: rule(), limb: rule(), night: rule(), hover: rule(), coast: rule(), borders: rule() };
    this.stems = this.lines(LINE_FLOATS);
    this.arcs = this.lines(LINE_FLOATS);
    const p = this.point;
    const pts = () =>
      new Instances(gl, [[p.at('aA'), 3], [p.at('aInk'), 4], [p.at('aForm'), 2]], { loc: p.at('aCorner'), buf: this.corners, size: 2 });
    this.caps = pts();
    this.fx = pts();

    const grat: number[] = [];
    for (let x = -170; x <= 170; x += 10) pushLine(grat, [[x, x % 90 ? -80 : -90], [x, x % 90 ? 80 : 90]]);
    for (let y = -80; y <= 80; y += 10) if (y) pushLine(grat, [[-180, y], [0, y], [180, y]]);
    this.rules.graticule.set(new Float32Array(grat));
    const eq: number[] = [];
    pushLine(eq, [[-180, 0], [0, 0], [180, 0]]);
    this.rules.equator.set(new Float32Array(eq));
    const edge: number[] = [];
    const R = Math.PI / 180;
    for (const x of [-180, 180]) for (let y = -90; y < 90; y += 2) edge.push(x * R, y * R, 0, x * R, (y + 2) * R, 0);
    for (const y of [-90, 90]) for (let x = -180; x < 180; x += 10) edge.push(x * R, y * R, 0, (x + 10) * R, y * R, 0);
    this.rules.edge.set(new Float32Array(edge));

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  private quad(v: number[]): WebGLBuffer {
    const gl = this.gl;
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    return b;
  }

  private lines(floats: 6 | typeof LINE_FLOATS): Instances {
    const p = this.line;
    const f: Array<[number, number]> = [[p.at('aA'), 3], [p.at('aB'), 3]];
    if (floats > 6) f.push([p.at('aInk'), 4], [p.at('aWide'), 1]);
    return new Instances(this.gl, f, { loc: p.at('aCorner'), buf: this.ends, size: 2 });
  }

  /** The paper: a lon/lat grid the vertex shader bends into a globe or lays flat. */
  private makeGrid() {
    const gl = this.gl;
    const [nx, ny] = [180, 90];
    const pos = new Float32Array((nx + 1) * (ny + 1) * 2);
    let o = 0;
    for (let j = 0; j <= ny; j++)
      for (let i = 0; i <= nx; i++) {
        pos[o++] = (i / nx - 0.5) * 2 * Math.PI;
        pos[o++] = (j / ny - 0.5) * Math.PI;
      }
    const idx = new Uint16Array(nx * ny * 6);
    o = 0;
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i;
        idx.set([a, a + 1, a + nx + 1, a + 1, a + nx + 2, a + nx + 1], o);
        o += 6;
      }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    const loc = this.surface.at('aLL');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, n: idx.length };
  }

  resize(w: number, h: number, dpr: number) {
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
  }

  setWorld(w: World) {
    const gl = this.gl;
    this.rules.coast.set(w.coast);
    this.rules.borders.set(w.borders);
    const size = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, w.detail === 50 ? 8192 : 4096);
    gl.bindTexture(gl.TEXTURE_2D, this.ids);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, size, size / 2, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.ids, 0);
    gl.viewport(0, 0, size, size / 2);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const p = program(gl, ID_VERT, ID_FRAG);
    p.use();
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, w.fills, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(p.at('aP'));
    gl.vertexAttribPointer(p.at('aP'), 3, gl.FLOAT, false, 0, 0);
    for (const shift of [-360, 360, 0]) {
      p.f('uShift', shift);
      gl.drawArrays(gl.TRIANGLES, 0, w.fills.length / 3);
    }
    gl.bindVertexArray(null);
    gl.deleteVertexArray(vao);
    gl.deleteBuffer(buf);
    gl.deleteFramebuffer(fb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.enable(gl.BLEND);
  }

  /** Per country number: tint, hover, quiet, unused. */
  setTints(rgba: Uint8Array) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tints);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  }

  setHeat(rg: Uint8Array) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.heat);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, HEAT_W, HEAT_H, gl.RG, gl.UNSIGNED_BYTE, rg);
  }

  setHover(pieces: Float32Array) {
    this.rules.hover.set(pieces);
  }
  setTerminator(pieces: Float32Array) {
    this.rules.night.set(pieces);
  }

  private camera(p: Program, c: Camera) {
    p.m3('uRot', c.rotation());
    p.f('uCentre', ...c.centre());
    p.f('uFlat', c.flat);
    p.f('uPitch', Math.sin(c.pitch), Math.cos(c.pitch));
    p.f('uDist', c.dist);
    p.f('uFocal', c.focal);
    p.f('uOrigin', c.ox, c.oy);
    p.f('uSize', c.w, c.h);
  }

  draw(c: Camera, f: Frame) {
    const gl = this.gl;
    const pal = f.palette;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const s = this.surface;
    s.use();
    this.camera(s, c);
    for (const [i, [n, t]] of (
      [
        ['uIds', this.ids],
        ['uCountry', this.tints],
        ['uHeat', this.heat],
      ] as const
    ).entries()) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
      s.i(n, i);
    }
    gl.activeTexture(gl.TEXTURE0);
    s.f('uPaper', ...pal.surface);
    s.f('uShade', ...pal.shade);
    s.f('uLand', ...pal.land);
    s.f('uSignal', ...pal.signal);
    s.f('uSevere', ...pal.high);
    s.f('uShadeBy', pal.shadeBy);
    s.f('uNight', f.night ? 1 : 0);
    s.f('uDensity', f.density);
    s.f('uScale', c.scale);
    s.f('uLevel', Math.max(0, Math.log2((c.scale * 0.0349066) / 4.6)));
    s.f('uDpr', this.dpr);
    s.f('uSun', ...f.sun);
    if (c.flat < 0.5) {
      gl.enable(gl.CULL_FACE);
      gl.frontFace(gl.CCW);
    }
    gl.bindVertexArray(this.grid.vao);
    gl.drawElements(gl.TRIANGLES, this.grid.n, gl.UNSIGNED_SHORT, 0);
    gl.disable(gl.CULL_FACE);

    const l = this.line;
    l.use();
    this.camera(l, c);
    l.f('uDpr', this.dpr);
    l.f('uAlt', 1);
    l.f('uLocal', 0);
    l.f('uInstanced', 0);
    const rule = (i: Instances, ink: Rgb, a: number, w: number) => {
      if (a <= 0 || !i.count) return;
      l.f('uInk', ...ink, a);
      l.f('uWide', w);
      i.draw();
    };
    const r = this.rules;
    rule(r.graticule, pal.line, 1, 0.75);
    rule(r.borders, pal.ink3, 0.55, 0.75);
    rule(r.coast, pal.ink, 1, 1.1);
    rule(r.equator, pal.ink3, 1, 1);
    rule(r.edge, pal.ink, c.flat, 1.25);
    if (f.night) rule(r.night, pal.ink3, 1, 1);
    rule(r.hover, pal.signal, 1, 1.75);
    if (c.flat < 1) {
      r.limb.set(limb(c));
      l.f('uLocal', 1);
      rule(r.limb, pal.ink, (1 - c.flat) ** 3, 1.25);
      l.f('uLocal', 0);
    }

    l.f('uInstanced', 1);
    l.f('uAlt', f.alt);
    l.f('uGrow', 1);
    l.f('uPolar', c.flat);
    if (f.arcs) this.arcs.draw();
    l.f('uPolar', 0);
    l.f('uGrow', f.grow);
    if (f.events) this.stems.draw();

    const p = this.point;
    p.use();
    this.camera(p, c);
    p.f('uDpr', this.dpr);
    p.f('uAlt', f.alt);
    p.f('uPaper', ...pal.surface);
    p.f('uGrow', f.grow);
    if (f.events) this.caps.draw();
    p.f('uGrow', 1);
    this.fx.draw();
    gl.bindVertexArray(null);
  }

  destroy() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/** The globe's edge as the camera sees it, in the camera's local frame. */
function limb(c: Camera): Float32Array {
  const e = c.eye();
  const D = Math.hypot(...e);
  const u = e.map((v) => v / D) as [number, number, number];
  const r = Math.sqrt(1 - 1 / (D * D));
  // two axes across the line of sight
  const a: [number, number, number] = [1, 0, 0];
  const b: [number, number, number] = [0, u[2], -u[1]];
  const n = 160;
  const out = new Float32Array(n * 6);
  const at = (i: number) => {
    const t = (i / n) * 2 * Math.PI;
    return [0, 1, 2].map((k) => u[k]! / D + r * (a[k]! * Math.cos(t) + b[k]! * Math.sin(t)));
  };
  for (let i = 0; i < n; i++) out.set([...at(i), ...at(i + 1)], i * 6);
  return out;
}
