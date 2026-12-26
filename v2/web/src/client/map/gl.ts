// The few WebGL2 calls the map needs, without a library.

export type GL = WebGL2RenderingContext;

export interface Program {
  use(): void;
  at(name: string): number;
  f(name: string, ...v: number[]): void;
  i(name: string, v: number): void;
  m3(name: string, v: number[]): void;
}

export function program(gl: GL, vert: string, frag: string): Program {
  const p = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vert],
    [gl.FRAGMENT_SHADER, frag],
  ] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, `#version 300 es\nprecision highp float;\nprecision highp int;\n${src}`);
    gl.compileShader(s);
    gl.attachShader(p, s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
  const locs = new Map<string, WebGLUniformLocation | null>();
  const loc = (n: string) => {
    if (!locs.has(n)) locs.set(n, gl.getUniformLocation(p, n));
    return locs.get(n)!;
  };
  return {
    use: () => gl.useProgram(p),
    at: (n) => gl.getAttribLocation(p, n),
    f(n, ...v) {
      const l = loc(n);
      if (v.length === 1) gl.uniform1f(l, v[0]!);
      else if (v.length === 2) gl.uniform2f(l, v[0]!, v[1]!);
      else if (v.length === 3) gl.uniform3f(l, v[0]!, v[1]!, v[2]!);
      else gl.uniform4f(l, v[0]!, v[1]!, v[2]!, v[3]!);
    },
    i: (n, v) => gl.uniform1i(loc(n), v),
    m3: (n, v) => gl.uniformMatrix3fv(loc(n), false, v),
  };
}

/** Per-instance floats, laid out as consecutive fields of the given sizes. */
export class Instances {
  readonly vao: WebGLVertexArrayObject;
  private readonly buf: WebGLBuffer;
  private readonly stride: number;
  private bytes = 0;
  count = 0;

  constructor(
    private readonly gl: GL,
    fields: Array<[loc: number, size: number]>,
    corner: { loc: number; buf: WebGLBuffer; size: number },
  ) {
    this.vao = gl.createVertexArray();
    this.buf = gl.createBuffer();
    this.stride = fields.reduce((s, [, n]) => s + n, 0);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, corner.buf);
    gl.enableVertexAttribArray(corner.loc);
    gl.vertexAttribPointer(corner.loc, corner.size, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    let off = 0;
    for (const [loc, size] of fields) {
      if (loc >= 0) {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, this.stride * 4, off * 4);
        gl.vertexAttribDivisor(loc, 1);
      }
      off += size;
    }
    gl.bindVertexArray(null);
  }

  set(data: Float32Array) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    if (data.byteLength > this.bytes) {
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      this.bytes = data.byteLength;
    } else gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    this.count = data.length / this.stride;
  }

  draw() {
    if (!this.count) return;
    this.gl.bindVertexArray(this.vao);
    this.gl.drawArraysInstanced(this.gl.TRIANGLE_STRIP, 0, 4, this.count);
  }
}

export function texture(gl: GL, filter: number): WebGLTexture {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
