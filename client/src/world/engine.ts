import type { WorldEmote } from "../protocol.ts";
import { renderPeerBadge, renderTextureSpec } from "./textures.ts";
import type { Interactable, PeerRenderState, PointLight, PulseKind, SceneBox, WorldScene } from "./types.ts";

export interface CameraState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

/** SLA Tribunal effects: dunce caps, lights down, the verdict's spotlight. */
export interface RenderFx {
  /** User ids wearing the dunce cap. */
  caps: ReadonlySet<number>;
  /** 0 (normal) → 1 (lights down). */
  dim: number;
  spotlight: { x: number; z: number } | null;
}

const NO_FX: RenderFx = { caps: new Set(), dim: 0, spotlight: null };
const SPOT_COLOR: readonly [number, number, number] = [1.0, 0.92, 0.7];

export interface WorldRenderer {
  readonly mode: "webgl2" | "canvas2d";
  resize(width: number, height: number): void;
  render(camera: CameraState, timeSec: number, peers: readonly PeerRenderState[], highlighted: Interactable | null, fx?: RenderFx): void;
  dispose(): void;
}

const VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in vec2 aUv;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat3 uNormalMat;
uniform vec2 uUvScale;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(uNormalMat * aNorm);
  vUv = aUv * uUvScale;
  gl_Position = uViewProj * wp;
}
`;

/** Single source of truth for the shader light arrays/loop and the uniform uploads. */
export const MAX_LIGHTS = 12;

export const FRAG_SRC = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;

uniform vec3 uCamPos;
uniform vec3 uColor;
uniform vec3 uEmissive;
uniform float uAlpha;
uniform int uUseTex;
uniform sampler2D uTex;
uniform float uTime;
uniform int uPulse;
uniform float uHighlight;
uniform float uAmbient;

uniform int uLightCount;
uniform vec3 uLightPos[${MAX_LIGHTS}];
uniform vec3 uLightColor[${MAX_LIGHTS}];
uniform vec2 uLightParams[${MAX_LIGHTS}]; // x = intensity, y = radius

out vec4 fragColor;

void main() {
  vec4 texSample = uUseTex == 1 ? texture(uTex, vUv) : vec4(1.0);
  if (uUseTex == 1 && texSample.a < 0.08) discard;

  vec3 base = uUseTex == 1 ? texSample.rgb : uColor;
  vec3 N = normalize(vNormal);

  // Subtle hemisphere ambient so architecture always reads clearly
  float hemi = N.y * 0.5 + 0.5;
  vec3 lit = base * mix(vec3(0.24, 0.28, 0.38), vec3(0.42, 0.48, 0.62), hemi) * uAmbient;

  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec3 L = uLightPos[i] - vWorldPos;
    float d = length(L);
    float rad = uLightParams[i].y;
    if (d < rad) {
      float att = pow(1.0 - d / rad, 1.7) * uLightParams[i].x;
      float diff = max(dot(N, L / max(d, 0.001)), 0.0);
      lit += base * uLightColor[i] * (diff * 0.85 + 0.22) * att;
    }
  }

  float pulseFactor = 1.0;
  if (uPulse == 1) {
    // Urgent crimson pulse
    pulseFactor = 0.78 + 0.35 * sin(uTime * 5.2);
  } else if (uPulse == 2) {
    // Server rack LED shimmer
    pulseFactor = 0.88 + 0.16 * sin(uTime * 3.8 + vWorldPos.z * 2.1 + vWorldPos.x);
  } else if (uPulse == 3) {
    // Hologram shimmer
    pulseFactor = 0.85 + 0.22 * sin(uTime * 2.6 + vWorldPos.y * 5.0);
  } else if (uPulse == 4) {
    // Haunted 2nd-floor printer flicker
    pulseFactor = 0.75 + 0.35 * sin(uTime * 11.0) * cos(uTime * 4.3);
  }

  vec3 glow = uUseTex == 1 ? texSample.rgb * uEmissive * pulseFactor : uEmissive * pulseFactor;
  vec3 col = lit + glow;

  if (uHighlight > 0.5) {
    float rim = 1.0 - max(dot(N, normalize(uCamPos - vWorldPos)), 0.0);
    col += vec3(0.22, 0.78, 1.0) * (0.14 + 0.32 * rim * rim);
  }

  // Smooth atmospheric depth fog
  float dist = length(uCamPos - vWorldPos);
  float fog = 1.0 - exp(-pow(dist * 0.024, 1.65));
  vec3 fogColor = vec3(0.035, 0.055, 0.115);
  col = mix(col, fogColor, clamp(fog, 0.0, 0.92));

  fragColor = vec4(col, uAlpha * texSample.a);
}
`;

function pulseCode(p?: PulseKind): number {
  switch (p) {
    case "urgent":
      return 1;
    case "rack":
      return 2;
    case "holo":
      return 3;
    case "fire":
      return 4;
    case "none":
    case undefined:
      return 0;
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length === 3) {
    const r = parseInt(clean[0]! + clean[0]!, 16) / 255;
    const g = parseInt(clean[1]! + clean[1]!, 16) / 255;
    const b = parseInt(clean[2]! + clean[2]!, 16) / 255;
    return [r, g, b];
  }
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
    ];
  }
  return [0.22, 0.74, 0.97];
}

// Column-major 4x4 matrix helpers
function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r]! * b[c * 4]! +
        a[4 + r]! * b[c * 4 + 1]! +
        a[8 + r]! * b[c * 4 + 2]! +
        a[12 + r]! * b[c * 4 + 3]!;
    }
  }
  return out;
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 0.1);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function mat4View(cam: CameraState): Float32Array {
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);

  // Right-handed basis matching layout.ts: forward = (-sy*cp, sp, -cy*cp)
  const fx = -sy * cp;
  const fy = sp;
  const fz = -cy * cp;

  const rx = cy;
  const ry = 0;
  const rz = -sy;

  // up = right x forward
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  const out = new Float32Array(16);
  out[0] = rx;
  out[1] = ux;
  out[2] = -fx;
  out[4] = ry;
  out[5] = uy;
  out[6] = -fy;
  out[8] = rz;
  out[9] = uz;
  out[10] = -fz;
  out[12] = -(rx * cam.x + ry * cam.y + rz * cam.z);
  out[13] = -(ux * cam.x + uy * cam.y + uz * cam.z);
  out[14] = fx * cam.x + fy * cam.y + fz * cam.z;
  out[15] = 1;
  return out;
}

function mat4Model(x: number, y: number, z: number, sx: number, sy: number, sz: number, rotY = 0): Float32Array {
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  const out = new Float32Array(16);
  // Column 0: rotY * (sx, 0, 0) = (c*sx, 0, -s*sx)
  out[0] = c * sx;
  out[2] = -s * sx;
  // Column 1: (0, sy, 0)
  out[5] = sy;
  // Column 2: rotY * (0, 0, sz) = (s*sz, 0, c*sz)
  out[8] = s * sz;
  out[10] = c * sz;
  // Column 3: translation
  out[12] = x;
  out[13] = y;
  out[14] = z;
  out[15] = 1;
  return out;
}

function mat3RotY(rotY = 0): Float32Array {
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  return new Float32Array([c, 0, -s, 0, 1, 0, s, 0, c]);
}

/** Unit cube geometry (36 vertices: 6 faces × 2 tris, pos + normal + uv). Front face is +Z (indices 0..6). */
function buildCubeVertices(): Float32Array {
  // Each face: 6 vertices × (px, py, pz, nx, ny, nz, u, v)
  // Order: +Z (0..6), -Z (6..12), +X (12..18), -X (18..24), +Y (24..30), -Y (30..36)
  return new Float32Array([
    // +Z front (facing viewer at +Z: left = -X -> u=0, top = +Y -> v=0)
    -0.5, -0.5, 0.5, 0, 0, 1, 0, 1,
    0.5, -0.5, 0.5, 0, 0, 1, 1, 1,
    0.5, 0.5, 0.5, 0, 0, 1, 1, 0,
    -0.5, -0.5, 0.5, 0, 0, 1, 0, 1,
    0.5, 0.5, 0.5, 0, 0, 1, 1, 0,
    -0.5, 0.5, 0.5, 0, 0, 1, 0, 0,

    // -Z back
    0.5, -0.5, -0.5, 0, 0, -1, 0, 1,
    -0.5, -0.5, -0.5, 0, 0, -1, 1, 1,
    -0.5, 0.5, -0.5, 0, 0, -1, 1, 0,
    0.5, -0.5, -0.5, 0, 0, -1, 0, 1,
    -0.5, 0.5, -0.5, 0, 0, -1, 1, 0,
    0.5, 0.5, -0.5, 0, 0, -1, 0, 0,

    // +X right
    0.5, -0.5, 0.5, 1, 0, 0, 0, 1,
    0.5, -0.5, -0.5, 1, 0, 0, 1, 1,
    0.5, 0.5, -0.5, 1, 0, 0, 1, 0,
    0.5, -0.5, 0.5, 1, 0, 0, 0, 1,
    0.5, 0.5, -0.5, 1, 0, 0, 1, 0,
    0.5, 0.5, 0.5, 1, 0, 0, 0, 0,

    // -X left
    -0.5, -0.5, -0.5, -1, 0, 0, 0, 1,
    -0.5, -0.5, 0.5, -1, 0, 0, 1, 1,
    -0.5, 0.5, 0.5, -1, 0, 0, 1, 0,
    -0.5, -0.5, -0.5, -1, 0, 0, 0, 1,
    -0.5, 0.5, 0.5, -1, 0, 0, 1, 0,
    -0.5, 0.5, -0.5, -1, 0, 0, 0, 0,

    // +Y top
    -0.5, 0.5, 0.5, 0, 1, 0, 0, 1,
    0.5, 0.5, 0.5, 0, 1, 0, 1, 1,
    0.5, 0.5, -0.5, 0, 1, 0, 1, 0,
    -0.5, 0.5, 0.5, 0, 1, 0, 0, 1,
    0.5, 0.5, -0.5, 0, 1, 0, 1, 0,
    -0.5, 0.5, -0.5, 0, 1, 0, 0, 0,

    // -Y bottom
    -0.5, -0.5, -0.5, 0, -1, 0, 0, 1,
    0.5, -0.5, -0.5, 0, -1, 0, 1, 1,
    0.5, -0.5, 0.5, 0, -1, 0, 1, 0,
    -0.5, -0.5, -0.5, 0, -1, 0, 0, 1,
    0.5, -0.5, 0.5, 0, -1, 0, 1, 0,
    -0.5, -0.5, 0.5, 0, -1, 0, 0, 0,
  ]);
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("shader alloc failed");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) || "shader compile error";
    gl.deleteShader(sh);
    throw new Error(info);
  }
  return sh;
}

class WebGL2WorldRenderer implements WorldRenderer {
  readonly mode = "webgl2" as const;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;
  private readonly textures = new Map<string, WebGLTexture>();
  private readonly badgeCache = new Map<string, { key: string; tex: WebGLTexture }>();
  private readonly opaqueBoxes: SceneBox[];
  private readonly alphaBoxes: SceneBox[];
  private width = 1;
  private height = 1;

  private readonly uViewProj: WebGLUniformLocation;
  private readonly uModel: WebGLUniformLocation;
  private readonly uNormalMat: WebGLUniformLocation;
  private readonly uUvScale: WebGLUniformLocation;
  private readonly uCamPos: WebGLUniformLocation;
  private readonly uColor: WebGLUniformLocation;
  private readonly uEmissive: WebGLUniformLocation;
  private readonly uAlpha: WebGLUniformLocation;
  private readonly uUseTex: WebGLUniformLocation;
  private readonly uTex: WebGLUniformLocation;
  private readonly uTime: WebGLUniformLocation;
  private readonly uPulse: WebGLUniformLocation;
  private readonly uHighlight: WebGLUniformLocation;
  private readonly uAmbient: WebGLUniformLocation;
  private readonly uLightCount: WebGLUniformLocation | null;
  private readonly uLightPos: WebGLUniformLocation | null;
  private readonly uLightColor: WebGLUniformLocation | null;
  private readonly uLightParams: WebGLUniformLocation | null;
  private readonly lights: PointLight[];
  private fxKey = "";

  constructor(gl: WebGL2RenderingContext, scene: WorldScene) {
    this.gl = gl;
    this.opaqueBoxes = scene.boxes.filter((b) => (b.alpha ?? 1) >= 0.99);
    this.alphaBoxes = scene.boxes.filter((b) => (b.alpha ?? 1) < 0.99);

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    if (!prog) throw new Error("program alloc failed");
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || "program link failed");
    }
    this.program = prog;

    this.uViewProj = gl.getUniformLocation(prog, "uViewProj")!;
    this.uModel = gl.getUniformLocation(prog, "uModel")!;
    this.uNormalMat = gl.getUniformLocation(prog, "uNormalMat")!;
    this.uUvScale = gl.getUniformLocation(prog, "uUvScale")!;
    this.uCamPos = gl.getUniformLocation(prog, "uCamPos")!;
    this.uColor = gl.getUniformLocation(prog, "uColor")!;
    this.uEmissive = gl.getUniformLocation(prog, "uEmissive")!;
    this.uAlpha = gl.getUniformLocation(prog, "uAlpha")!;
    this.uUseTex = gl.getUniformLocation(prog, "uUseTex")!;
    this.uTex = gl.getUniformLocation(prog, "uTex")!;
    this.uTime = gl.getUniformLocation(prog, "uTime")!;
    this.uPulse = gl.getUniformLocation(prog, "uPulse")!;
    this.uHighlight = gl.getUniformLocation(prog, "uHighlight")!;
    this.uAmbient = gl.getUniformLocation(prog, "uAmbient")!;
    this.uLightCount = gl.getUniformLocation(prog, "uLightCount");
    this.uLightPos = gl.getUniformLocation(prog, "uLightPos");
    this.uLightColor = gl.getUniformLocation(prog, "uLightColor");
    this.uLightParams = gl.getUniformLocation(prog, "uLightParams");

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("buffer alloc failed");
    this.vao = vao;
    this.vbo = vbo;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, buildCubeVertices(), gl.STATIC_DRAW);
    const stride = 8 * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 6 * 4);
    gl.bindVertexArray(null);

    // Upload the scene's lights (again only when the Tribunal's effects change)
    gl.useProgram(prog);
    this.lights = scene.lights.slice(0, MAX_LIGHTS);
    this.uploadLights(NO_FX);
    gl.uniform1i(this.uTex, 0);

    // Upload all procedural Canvas2D textures
    for (const spec of scene.textures) {
      const surface = renderTextureSpec(spec);
      const repeat = spec.kind === "floor_hub" || spec.kind === "floor_dc" || spec.kind === "floor_warm" || spec.kind === "wall_panel" || spec.kind === "ceiling_grid";
      this.textures.set(spec.id, this.uploadTexture(surface, repeat));
    }

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.clearColor(0.035, 0.055, 0.115, 1);
  }

  /** Scene lights dimmed by `fx.dim`, plus the spotlight in the first free slot. */
  private uploadLights(fx: RenderFx): void {
    const gl = this.gl;
    const key = `${fx.dim.toFixed(2)}|${fx.spotlight ? `${fx.spotlight.x.toFixed(2)},${fx.spotlight.z.toFixed(2)}` : ""}`;
    if (key === this.fxKey) return;
    this.fxKey = key;
    const scale = 1 - 0.85 * fx.dim;
    const lights: PointLight[] = this.lights.map((l) => ({ ...l, intensity: l.intensity * scale }));
    if (fx.spotlight && lights.length < MAX_LIGHTS) {
      lights.push({ x: fx.spotlight.x, y: 4.4, z: fx.spotlight.z, color: SPOT_COLOR, intensity: 3.2, radius: 6.5 });
    }
    const posArr = new Float32Array(MAX_LIGHTS * 3);
    const colArr = new Float32Array(MAX_LIGHTS * 3);
    const parArr = new Float32Array(MAX_LIGHTS * 2);
    lights.forEach((l, i) => {
      posArr[i * 3] = l.x;
      posArr[i * 3 + 1] = l.y;
      posArr[i * 3 + 2] = l.z;
      colArr[i * 3] = l.color[0];
      colArr[i * 3 + 1] = l.color[1];
      colArr[i * 3 + 2] = l.color[2];
      parArr[i * 2] = l.intensity;
      parArr[i * 2 + 1] = l.radius;
    });
    gl.uniform1i(this.uLightCount, lights.length);
    gl.uniform3fv(this.uLightPos, posArr);
    gl.uniform3fv(this.uLightColor, colArr);
    gl.uniform2fv(this.uLightParams, parArr);
    gl.uniform1f(this.uAmbient, 1 - 0.7 * fx.dim);
  }

  private uploadTexture(canvas: HTMLCanvasElement, repeat: boolean): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("texture alloc failed");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.gl.viewport(0, 0, this.width, this.height);
  }

  private drawBox(b: SceneBox, highlightedId: string | null, extraRotY = 0, extraY = 0): void {
    const gl = this.gl;
    const rotY = (b.rotY ?? 0) + extraRotY;
    const model = mat4Model(b.x, b.y + extraY, b.z, b.w, b.h, b.d, rotY);
    gl.uniformMatrix4fv(this.uModel, false, model);
    gl.uniformMatrix3fv(this.uNormalMat, false, mat3RotY(rotY));
    gl.uniform3f(this.uColor, b.color[0], b.color[1], b.color[2]);
    const em = b.emissive ?? [0, 0, 0];
    gl.uniform3f(this.uEmissive, em[0], em[1], em[2]);
    gl.uniform1f(this.uAlpha, b.alpha ?? 1);
    gl.uniform1i(this.uPulse, pulseCode(b.pulse));
    gl.uniform1f(this.uHighlight, highlightedId && b.interactableId === highlightedId ? 1 : 0);

    const tex = b.texture ? this.textures.get(b.texture) : undefined;
    if (tex && b.frontOnly) {
      // Draw front (+Z, verts 0..6) textured, remaining 5 faces solid
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.uUseTex, 1);
      gl.uniform2f(this.uUvScale, 1, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      gl.uniform1i(this.uUseTex, 0);
      gl.uniform3f(this.uEmissive, 0, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 6, 30);
      return;
    }
    if (tex && b.topOnly) {
      const tile = b.tileScale ?? 0;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.uUseTex, 1);
      gl.uniform2f(this.uUvScale, tile > 0 ? b.w * tile : 1, tile > 0 ? b.d * tile : 1);
      gl.drawArrays(gl.TRIANGLES, 24, 6);

      gl.uniform1i(this.uUseTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 24);
      gl.drawArrays(gl.TRIANGLES, 30, 6);
      return;
    }
    if (tex) {
      const tile = b.tileScale ?? 1;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.uUseTex, 1);
      const sx = b.w >= b.d ? b.w * tile : b.d * tile;
      const sy = b.h >= 0.5 ? b.h * tile : b.d * tile;
      gl.uniform2f(this.uUvScale, Math.max(1, sx), Math.max(1, sy));
      gl.drawArrays(gl.TRIANGLES, 0, 36);
      return;
    }
    gl.uniform1i(this.uUseTex, 0);
    gl.uniform2f(this.uUvScale, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 36);
  }

  private badgeTexture(peer: PeerRenderState, activeEmote?: WorldEmote): WebGLTexture {
    const key = `${peer.name}|${peer.initials}|${peer.color}|${peer.fg}|${activeEmote ?? ""}`;
    const cached = this.badgeCache.get(peer.conn);
    if (cached && cached.key === key) return cached.tex;
    if (cached) this.gl.deleteTexture(cached.tex);
    const canvas = renderPeerBadge(peer.name, peer.initials, peer.color, peer.fg, activeEmote);
    const tex = this.uploadTexture(canvas, false);
    this.badgeCache.set(peer.conn, { key, tex });
    return tex;
  }

  /** A dunce cap: three stacked, shrinking boxes standing in for a cone. */
  private drawCap(peer: PeerRenderState, headTopY: number): void {
    const tiers: [number, number][] = [
      [0.34, 0.14],
      [0.24, 0.16],
      [0.13, 0.18],
    ];
    let y = headTopY;
    tiers.forEach(([w, h], i) => {
      this.drawBox(
        {
          id: `peer_cap_${i}_${peer.conn}`,
          x: peer.x,
          y: y + h / 2,
          z: peer.z,
          w,
          h,
          d: w,
          rotY: peer.yaw,
          color: i === 1 ? [0.92, 0.2, 0.28] : [0.98, 0.93, 0.72],
          emissive: i === 1 ? [0.3, 0.05, 0.08] : [0.22, 0.2, 0.14],
        },
        null,
      );
      y += h;
    });
  }

  private drawPeers(peers: readonly PeerRenderState[], cam: CameraState, timeSec: number, caps: ReadonlySet<number>): void {
    const gl = this.gl;
    const activeConns = new Set<string>();
    const nowMs = Date.now();

    for (const peer of peers) {
      activeConns.add(peer.conn);
      const rgb = hexToRgb(peer.color);
      const bob = peer.moving ? Math.abs(Math.sin(timeSec * 8.5)) * 0.09 : Math.sin(timeSec * 2.2) * 0.025;
      const baseY = Math.max(0, peer.y - 1.65);

      const cosY = Math.cos(peer.yaw);
      const sinY = Math.sin(peer.yaw);
      const stride = peer.moving ? Math.sin(timeSec * 8.5) * 0.14 : 0;

      // Ground glow ring
      this.drawBox(
        {
          id: `peer_ring_${peer.conn}`,
          x: peer.x,
          y: baseY + 0.02,
          z: peer.z,
          w: 0.78,
          h: 0.03,
          d: 0.78,
          rotY: timeSec * 0.8,
          color: rgb,
          emissive: rgb,
        },
        null,
      );
      // Stylized legs anchored to ground ring
      for (const side of [-0.15, 0.15] as const) {
        const legOff = side > 0 ? stride : -stride;
        const lx = peer.x + cosY * side - sinY * legOff;
        const lz = peer.z - sinY * side - cosY * legOff;
        this.drawBox(
          {
            id: `peer_leg_${side}_${peer.conn}`,
            x: lx,
            y: baseY + 0.28,
            z: lz,
            w: 0.18,
            h: 0.52,
            d: 0.22,
            rotY: peer.yaw,
            color: [0.14, 0.19, 0.29],
            emissive: [0.04, 0.06, 0.1],
          },
          null,
        );
      }
      // Stylized torso
      this.drawBox(
        {
          id: `peer_body_${peer.conn}`,
          x: peer.x,
          y: baseY + 0.9 + bob,
          z: peer.z,
          w: 0.56,
          h: 0.74,
          d: 0.34,
          rotY: peer.yaw,
          color: rgb,
          emissive: [rgb[0] * 0.28, rgb[1] * 0.28, rgb[2] * 0.28],
        },
        null,
      );
      // Arms
      for (const side of [-0.36, 0.36] as const) {
        const ax = peer.x + cosY * side;
        const az = peer.z - sinY * side;
        this.drawBox(
          {
            id: `peer_arm_${side}_${peer.conn}`,
            x: ax,
            y: baseY + 0.92 + bob,
            z: az,
            w: 0.14,
            h: 0.58,
            d: 0.18,
            rotY: peer.yaw,
            color: [rgb[0] * 0.82, rgb[1] * 0.82, rgb[2] * 0.82],
            emissive: [rgb[0] * 0.18, rgb[1] * 0.18, rgb[2] * 0.18],
          },
          null,
        );
      }
      // Head
      this.drawBox(
        {
          id: `peer_head_${peer.conn}`,
          x: peer.x,
          y: baseY + 1.52 + bob,
          z: peer.z,
          w: 0.42,
          h: 0.4,
          d: 0.4,
          rotY: peer.yaw,
          color: [0.9, 0.94, 0.99],
          emissive: [0.16, 0.2, 0.26],
        },
        null,
      );
      // Glowing cyan visor pointing along peer.yaw (local -Z = peer forward)
      const vx = peer.x - sinY * 0.2;
      const vz = peer.z - cosY * 0.2;
      this.drawBox(
        {
          id: `peer_visor_${peer.conn}`,
          x: vx,
          y: baseY + 1.54 + bob,
          z: vz,
          w: 0.32,
          h: 0.12,
          d: 0.08,
          rotY: peer.yaw,
          color: [0.22, 0.88, 1.0],
          emissive: [0.25, 0.88, 1.0],
        },
        null,
      );
      if (caps.has(peer.userId)) this.drawCap(peer, baseY + 1.72 + bob);

      // Camera-facing floating nameplate + emote billboard
      const emote = peer.emote && peer.emoteUntil > nowMs ? peer.emote : undefined;
      const tex = this.badgeTexture(peer, emote);
      const faceYaw = Math.atan2(cam.x - peer.x, cam.z - peer.z);
      const model = mat4Model(peer.x, baseY + 2.2 + bob, peer.z, 1.55, 0.58, 0.02, faceYaw);
      gl.uniformMatrix4fv(this.uModel, false, model);
      gl.uniformMatrix3fv(this.uNormalMat, false, mat3RotY(faceYaw));
      gl.uniform3f(this.uColor, 1, 1, 1);
      gl.uniform3f(this.uEmissive, 0.85, 0.85, 0.85);
      gl.uniform1f(this.uAlpha, 1);
      gl.uniform1i(this.uPulse, 0);
      gl.uniform1f(this.uHighlight, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.uUseTex, 1);
      gl.uniform2f(this.uUvScale, 1, 1);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.disable(gl.BLEND);
    }

    // Evict textures of departed peers
    for (const [conn, entry] of this.badgeCache.entries()) {
      if (!activeConns.has(conn)) {
        gl.deleteTexture(entry.tex);
        this.badgeCache.delete(conn);
      }
    }
  }

  render(camera: CameraState, timeSec: number, peers: readonly PeerRenderState[], highlighted: Interactable | null, fx: RenderFx = NO_FX): void {
    const gl = this.gl;
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    this.uploadLights(fx);
    gl.bindVertexArray(this.vao);

    const proj = mat4Perspective((66 * Math.PI) / 180, this.width / this.height, 0.12, 95);
    const view = mat4View(camera);
    const vp = mat4Mul(proj, view);
    gl.uniformMatrix4fv(this.uViewProj, false, vp);
    gl.uniform3f(this.uCamPos, camera.x, camera.y, camera.z);
    gl.uniform1f(this.uTime, timeSec);

    const hiId = highlighted?.id ?? null;

    // 1. Opaque geometry
    for (const b of this.opaqueBoxes) {
      this.drawBox(b, hiId);
    }

    // 2. Multiplayer technician avatars
    if (peers.length > 0) {
      this.drawPeers(peers, camera, timeSec, fx.caps);
    }

    // 3. Translucent hologram / flame overlays
    if (this.alphaBoxes.length > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      for (const b of this.alphaBoxes) {
        const spin = b.pulse === "holo" ? timeSec * 0.75 : b.pulse === "fire" ? timeSec * 2.4 : 0;
        const hover = b.pulse === "holo" ? Math.sin(timeSec * 2.1) * 0.08 : 0;
        this.drawBox(b, hiId, spin, hover);
      }
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    for (const tex of this.textures.values()) gl.deleteTexture(tex);
    this.textures.clear();
    for (const entry of this.badgeCache.values()) gl.deleteTexture(entry.tex);
    this.badgeCache.clear();
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}

/**
 * Clean Canvas 2D fallback renderer (interactive camera-centered 2.5D architectural view)
 * used automatically when WebGL2 context creation is unavailable.
 */
class Fallback2DRenderer implements WorldRenderer {
  readonly mode = "canvas2d" as const;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scene: WorldScene;
  private width = 1;
  private height = 1;

  constructor(ctx: CanvasRenderingContext2D, scene: WorldScene) {
    this.ctx = ctx;
    this.scene = scene;
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
  }

  render(camera: CameraState, _timeSec: number, peers: readonly PeerRenderState[], highlighted: Interactable | null, fx: RenderFx = NO_FX): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    ctx.fillStyle = "#080f1e";
    ctx.fillRect(0, 0, w, h);

    const scale = Math.min(w, h) / 34;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(camera.yaw);
    ctx.translate(-camera.x * scale, -camera.z * scale);

    // Rooms
    for (const r of this.scene.rooms) {
      ctx.fillStyle = "rgba(18, 30, 52, 0.92)";
      ctx.strokeStyle = r.color;
      ctx.lineWidth = 2.5;
      ctx.fillRect(r.box.minX * scale, r.box.minZ * scale, (r.box.maxX - r.box.minX) * scale, (r.box.maxZ - r.box.minZ) * scale);
      ctx.strokeRect(r.box.minX * scale, r.box.minZ * scale, (r.box.maxX - r.box.minX) * scale, (r.box.maxZ - r.box.minZ) * scale);
    }

    // Interactables
    for (const item of this.scene.interactables) {
      const ix = item.center[0] * scale;
      const iz = item.center[2] * scale;
      const isHi = highlighted?.id === item.id;
      ctx.fillStyle = item.accent;
      ctx.beginPath();
      ctx.arc(ix, iz, isHi ? 9 : 6, 0, Math.PI * 2);
      ctx.fill();
      if (isHi) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    // Peers (a dunce cap is a small cream triangle beside the dot)
    for (const p of peers) {
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x * scale, p.z * scale, 7, 0, Math.PI * 2);
      ctx.fill();
      if (fx.caps.has(p.userId)) {
        ctx.fillStyle = "#fdf1b8";
        ctx.beginPath();
        ctx.moveTo(p.x * scale + 9, p.z * scale - 14);
        ctx.lineTo(p.x * scale + 14, p.z * scale - 4);
        ctx.lineTo(p.x * scale + 4, p.z * scale - 4);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Lights down, then the spotlight on the loser
    if (fx.dim > 0) {
      ctx.fillStyle = `rgba(2, 6, 23, ${(0.6 * fx.dim).toFixed(3)})`;
      ctx.fillRect(this.scene.bounds.minX * scale, this.scene.bounds.minZ * scale, (this.scene.bounds.maxX - this.scene.bounds.minX) * scale, (this.scene.bounds.maxZ - this.scene.bounds.minZ) * scale);
    }
    if (fx.spotlight) {
      ctx.fillStyle = "rgba(255, 236, 179, 0.35)";
      ctx.beginPath();
      ctx.arc(fx.spotlight.x * scale, fx.spotlight.z * scale, 2 * scale, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();

    // Player cone in center (always pointing up on screen in camera-relative mode)
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.fillStyle = "rgba(56, 189, 248, 0.18)";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, 120, -Math.PI * 0.72, -Math.PI * 0.28);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#38bdf8";
    ctx.beginPath();
    ctx.moveTo(0, -11);
    ctx.lineTo(8, 9);
    ctx.lineTo(-8, 9);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  dispose(): void {
    /* nothing to release */
  }
}

export function createWorldRenderer(canvas: HTMLCanvasElement, scene: WorldScene): WorldRenderer {
  try {
    const gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "high-performance" });
    if (gl) {
      return new WebGL2WorldRenderer(gl, scene);
    }
  } catch {
    /* fall back to 2D */
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Neither WebGL2 nor Canvas 2D is available");
  return new Fallback2DRenderer(ctx, scene);
}
