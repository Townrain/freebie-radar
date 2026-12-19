import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { getCurrentPalette, getCurrentTheme, subscribePalette, subscribeTheme } from "../lib/theme.ts";

/**
 * CY Liquid Glass 全套动态材质与交互引擎（仅 data-palette="liquid-glass" 时挂载，其它风格零开销）：
 * 1. WebGL2 流体噪声 Shader 背景（highp 精度、0.55× 降采样、24fps 限频、low-power，支持 contextlost 恢复、
 *    明暗切换原地更新 Uniform、失焦/后台即停；不支持或编译失败时切换独立 Canvas 回落 2D 绘制）；
 * 2. 单一委托 pointermove + rAF 合并追光（--mx / --my）；
 * 3. 按钮光标原点水波涟漪（.lg-ripple，卸载或切主题时自动清理）；
 * 4. 滚动联动玻璃厚度（仅写入 .feed-toolbar / header.sticky / .iris-progress，不污染 :root 触发整页重算）；
 * 5. React 托管的液态回弹滑动玻璃胶囊（SlidingPill，零全局 MutationObserver）。
 */

const SCALE = 0.55;
const FRAME_INTERVAL_MS = 1000 / 24;

interface ShaderPalette {
  c1: [number, number, number];
  c2: [number, number, number];
  c3: [number, number, number];
  c4: [number, number, number];
  c5: [number, number, number];
  scale: number;
  offset: [number, number];
  grain: number;
  lightPos: [number, number];
  lightColor: [number, number, number];
  lightCore: number;
  lightHalo: number;
  vignette: number;
  bottomFade: number;
  bloomThreshold: number;
  bloomRange: number;
  bloomStrength: number;
  bgHex: string;
}

const hex = (v: string): [number, number, number] => [
  parseInt(v.slice(1, 3), 16) / 255,
  parseInt(v.slice(3, 5), 16) / 255,
  parseInt(v.slice(5, 7), 16) / 255,
];

// 浅色：高明度零噪点「冰川清玉」丝绸光晕（与深色曜石成对）
const SHADER_LIGHT: ShaderPalette = {
  c1: hex("#f6fdfc"),
  c2: hex("#c2efe2"),
  c3: hex("#c4ebff"),
  c4: hex("#dcf7ee"),
  c5: hex("#ffffff"),
  scale: 1.2,
  offset: [0.26, 0.08],
  grain: 0.0,
  lightPos: [0.16, 0.8],
  lightColor: [0.96, 1.0, 0.99],
  lightCore: 0.13,
  lightHalo: 0.08,
  vignette: 0.0,
  bottomFade: 0.08,
  bloomThreshold: 0.88,
  bloomRange: 0.16,
  bloomStrength: 0.1,
  bgHex: "#f2fbf9",
};

// 深色：纯中性曜石 / 锌灰 / 暖钛微光，零深蓝底偏
const SHADER_DARK: ShaderPalette = {
  c1: hex("#09090b"),
  c2: hex("#121215"),
  c3: hex("#19191e"),
  c4: hex("#232224"),
  c5: hex("#0f0f11"),
  scale: 1.15,
  offset: [0.0, 0.0],
  grain: 0.014,
  lightPos: [0.22, 0.82],
  lightColor: [0.92, 0.91, 0.90],
  lightCore: 0.09,
  lightHalo: 0.06,
  vignette: 0.16,
  bottomFade: 0.22,
  bloomThreshold: 0.16,
  bloomRange: 0.22,
  bloomStrength: 0.14,
  bgHex: "#0b0b0d",
};

const VERTEX_SHADER = `#version 300 es
in vec4 a_position;
void main() { gl_Position = a_position; }`;

// 使用 highp float 避免长驻桌面标签页运行超过十几分钟后 u_time 出现半精度噪声抖动
const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec3 u_c1, u_c2, u_c3, u_c4, u_c5;
uniform float u_scale;
uniform vec2 u_offset;
uniform float u_grain;
uniform vec2 u_lightPos;
uniform vec3 u_lightColor;
uniform float u_lightCore;
uniform float u_lightHalo;
uniform float u_vignette;
uniform float u_bottomFade;
uniform float u_bloomThreshold;
uniform float u_bloomRange;
uniform float u_bloomStrength;
out vec4 fragColor;

vec3 mod289v3(vec3 x){return x-floor(x*(1./289.))*289.;}
vec4 mod289v4(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289v4(((x*34.)+1.)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-.85373472095314*r;}

float snoise(vec3 v){
  const vec2 C=vec2(1./6.,1./3.);
  const vec4 D=vec4(0.,.5,1.,2.);
  vec3 i=floor(v+dot(v,C.yyy));
  vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);
  vec3 l=1.-g;
  vec3 i1=min(g.xyz,l.zxy);
  vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;
  vec3 x2=x0-i2+C.yyy;
  vec3 x3=x0-D.yyy;
  i=mod289v3(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
  float n_=.142857142857;
  vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);
  vec4 y_=floor(j-7.*x_);
  vec4 x=x_*ns.x+vec4(ns.y);
  vec4 y=y_*ns.x+vec4(ns.y);
  vec4 h=1.-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);
  vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.+1.;
  vec4 s1=floor(b1)*2.+1.;
  vec4 sh=-step(h,vec4(0.));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;
  vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);
  vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
  vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.);
  m=m*m;
  return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}

float hash(vec2 p){
  vec3 p3=fract(vec3(p.xyx)*.1031);
  p3+=dot(p3,p3.yzx+33.33);
  return fract((p3.x+p3.y)*p3.z);
}

float fluidNoise(vec2 uv,float t){
  float n1=0.6*snoise(vec3(uv*.6,t*.08));
  float n2=0.6*snoise(vec3(uv*.6+5.2,t*.08+1.3));
  vec2 w1=vec2(n1,n2)*.6;
  float n3=0.6*snoise(vec3((uv+w1)*.7+1.7,t*.065+3.1));
  float n4=0.6*snoise(vec3((uv+w1)*.7+9.2,t*.065+5.7));
  vec2 w2=vec2(n3,n4)*.5;
  return 0.6*snoise(vec3((uv+w1+w2)*.5,t*.05));
}

void main(){
  float aspect=u_resolution.x/max(u_resolution.y,1.);
  vec2 uv=gl_FragCoord.xy/u_resolution;
  vec2 suv=vec2(uv.x*aspect,uv.y)*u_scale+u_offset;
  float t=u_time;
  float eps=.02;
  float nc=snoise(vec3(suv*.8,t*.05));
  float nx=snoise(vec3((suv+vec2(eps,0.))*.8,t*.05));
  float ny=snoise(vec3((suv+vec2(0.,eps))*.8,t*.05));
  vec2 uvD=suv+vec2(-(ny-nc)/eps,(nx-nc)/eps)*.036;

  float f=fluidNoise(uvD,t);
  float swirl=snoise(vec3(uvD*.8+f*1.4,t*.045))*.5+.5;
  float n=f*.5+.5;
  vec3 col=mix(u_c1,u_c2,smoothstep(.2,.52,n));
  col=mix(col,u_c3,smoothstep(.35,.68,n+swirl*.25));
  col=mix(col,u_c4,smoothstep(.58,.86,swirl)*.58);
  col=mix(col,u_c5,smoothstep(.48,.82,n*swirl)*.36);

  if(u_grain>0.){
    vec2 gp=floor((gl_FragCoord.xy+(uvD-suv)*u_resolution.y)/4.5);
    col+=(hash(gp)*2.-1.)*u_grain;
  }

  float luma=dot(col,vec3(.299,.587,.114));
  float bloom=smoothstep(u_bloomThreshold-u_bloomRange,u_bloomThreshold+u_bloomRange,luma);
  col+=(col*.85+u_lightColor*.15)*bloom*u_bloomStrength;

  float ld=length((uv-u_lightPos)*vec2(aspect,1.));
  float core=exp(-ld*ld*4.2);
  float halo=exp(-ld*1.7);
  col+=u_lightColor*(core*u_lightCore+halo*u_lightHalo);

  float vig=1.-smoothstep(.35,.8,length(uv-.5));
  col=mix(col*(1.-u_vignette),col,vig);
  col=mix(col,u_c5,pow(1.-uv.y,1.4)*u_bottomFade);
  fragColor=vec4(clamp(col,0.,1.),1.);
}`;

interface AuraLobe {
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  phase: number;
  lightColor: string;
  darkColor: string;
}

const FALLBACK_LOBES: AuraLobe[] = [
  { x: 0.18, y: 0.2, r: 0.6, vx: 0.08, vy: 0.06, phase: 0.0, lightColor: "rgba(194, 239, 226, 0.76)", darkColor: "rgba(228, 228, 235, 0.10)" },
  { x: 0.82, y: 0.18, r: 0.56, vx: -0.07, vy: 0.07, phase: 1.7, lightColor: "rgba(196, 235, 255, 0.74)", darkColor: "rgba(161, 161, 170, 0.08)" },
  { x: 0.52, y: 0.56, r: 0.64, vx: 0.06, vy: -0.07, phase: 3.1, lightColor: "rgba(220, 247, 238, 0.70)", darkColor: "rgba(113, 113, 122, 0.09)" },
  { x: 0.8, y: 0.82, r: 0.54, vx: -0.08, vy: -0.05, phase: 4.5, lightColor: "rgba(255, 255, 255, 0.86)", darkColor: "rgba(168, 162, 158, 0.06)" },
  { x: 0.16, y: 0.82, r: 0.54, vx: 0.07, vy: -0.06, phase: 5.4, lightColor: "rgba(206, 244, 236, 0.68)", darkColor: "rgba(212, 212, 216, 0.07)" },
];

interface UniformLocations {
  uTime: WebGLUniformLocation | null;
  uRes: WebGLUniformLocation | null;
  uC1: WebGLUniformLocation | null;
  uC2: WebGLUniformLocation | null;
  uC3: WebGLUniformLocation | null;
  uC4: WebGLUniformLocation | null;
  uC5: WebGLUniformLocation | null;
  uScale: WebGLUniformLocation | null;
  uOffset: WebGLUniformLocation | null;
  uGrain: WebGLUniformLocation | null;
  uLightPos: WebGLUniformLocation | null;
  uLightColor: WebGLUniformLocation | null;
  uLightCore: WebGLUniformLocation | null;
  uLightHalo: WebGLUniformLocation | null;
  uVignette: WebGLUniformLocation | null;
  uBottomFade: WebGLUniformLocation | null;
  uBloomThreshold: WebGLUniformLocation | null;
  uBloomRange: WebGLUniformLocation | null;
  uBloomStrength: WebGLUniformLocation | null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

function uploadPaletteUniforms(gl: WebGL2RenderingContext, locs: UniformLocations, cfg: ShaderPalette): void {
  gl.uniform3fv(locs.uC1, cfg.c1);
  gl.uniform3fv(locs.uC2, cfg.c2);
  gl.uniform3fv(locs.uC3, cfg.c3);
  gl.uniform3fv(locs.uC4, cfg.c4);
  gl.uniform3fv(locs.uC5, cfg.c5);
  gl.uniform1f(locs.uScale, cfg.scale);
  gl.uniform2fv(locs.uOffset, cfg.offset);
  gl.uniform1f(locs.uGrain, cfg.grain);
  gl.uniform2fv(locs.uLightPos, cfg.lightPos);
  gl.uniform3fv(locs.uLightColor, cfg.lightColor);
  gl.uniform1f(locs.uLightCore, cfg.lightCore);
  gl.uniform1f(locs.uLightHalo, cfg.lightHalo);
  gl.uniform1f(locs.uVignette, cfg.vignette);
  gl.uniform1f(locs.uBottomFade, cfg.bottomFade);
  gl.uniform1f(locs.uBloomThreshold, cfg.bloomThreshold);
  gl.uniform1f(locs.uBloomRange, cfg.bloomRange);
  gl.uniform1f(locs.uBloomStrength, cfg.bloomStrength);
}

/**
 * React 托管的液态回弹滑动玻璃胶囊（仅 liquid-glass 风格挂载）。
 * 放在 .channel-nav / .feed-view-switch / .scope-switch 内部作为首个子节点，
 * 避免 #root 全局 MutationObserver 和向 React 容器手动 prepend 非受控 DOM。
 */
export function SlidingPill({
  containerRef,
  activeKey,
  activeSelector = 'button[aria-pressed="true"]',
}: {
  containerRef: RefObject<HTMLElement | null>;
  activeKey: string;
  activeSelector?: string;
}) {
  const palette = useSyncExternalStore(subscribePalette, getCurrentPalette, getCurrentPalette);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const hasPlacedRef = useRef(false);

  useLayoutEffect(() => {
    if (palette !== "liquid-glass") {
      hasPlacedRef.current = false;
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    container.classList.add("lg-has-pill");
    return () => {
      container.classList.remove("lg-has-pill");
      hasPlacedRef.current = false;
    };
  }, [palette, containerRef]);

  useLayoutEffect(() => {
    if (palette !== "liquid-glass") return;
    const container = containerRef.current;
    const pill = pillRef.current;
    if (!container || !pill) return;

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const sync = () => {
      const active = container.querySelector<HTMLElement>(activeSelector);
      if (!active || active.offsetWidth === 0 || active.offsetHeight === 0) {
        pill.style.opacity = "0";
        hasPlacedRef.current = false;
        return;
      }
      pill.style.transition = !hasPlacedRef.current || reduced ? "none" : "";
      pill.style.opacity = "1";
      pill.style.width = `${active.offsetWidth}px`;
      pill.style.height = `${active.offsetHeight}px`;
      pill.style.transform = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
      if (!hasPlacedRef.current) {
        void pill.offsetWidth;
        hasPlacedRef.current = true;
      }
    };

    sync();
    const rafId = window.requestAnimationFrame(sync);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(container);
    window.addEventListener("resize", sync);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [palette, containerRef, activeKey, activeSelector]);

  if (palette !== "liquid-glass") return null;
  return <span ref={pillRef} aria-hidden="true" className="lg-sliding-pill" />;
}

export function GlassEffects({ routeKey }: { routeKey?: string }) {
  const palette = useSyncExternalStore(subscribePalette, getCurrentPalette, getCurrentPalette);
  const theme = useSyncExternalStore(subscribeTheme, getCurrentTheme, getCurrentTheme);
  const [useCanvas2d, setUseCanvas2d] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const themeRef = useRef(theme);
  const refreshThemeRef = useRef<(() => void) | null>(null);

  themeRef.current = theme;

  // 切回经典模式时重置降级标记，下次切回液态玻璃时重新尝试 WebGL2
  useEffect(() => {
    if (palette !== "liquid-glass" && useCanvas2d) setUseCanvas2d(false);
  }, [palette, useCanvas2d]);

  // 明暗模式切换时仅更新着色器 Uniform / 重绘一帧，不销毁重编译 WebGL Program
  useEffect(() => {
    refreshThemeRef.current?.();
  }, [theme]);

  // 1. Delegated pointer-light tracking (--mx / --my)
  useEffect(() => {
    if (palette !== "liquid-glass") return;
    let raf = 0;
    let pending: { target: HTMLElement; x: number; y: number } | null = null;
    const flush = () => {
      raf = 0;
      if (!pending) return;
      const { target, x, y } = pending;
      pending = null;
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--mx", `${Math.round(x - rect.left)}px`);
      target.style.setProperty("--my", `${Math.round(y - rect.top)}px`);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = e.target as HTMLElement | null;
      const card = el?.closest?.(".feed-card, .panel, .resource-row") as HTMLElement | null;
      if (!card || card.closest(".site-dialog")) return;
      pending = { target: card, x: e.clientX, y: e.clientY };
      if (!raf) raf = window.requestAnimationFrame(flush);
    };
    document.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [palette]);

  // 2. Click-origin water ripple on glass buttons (cleans up host class & timers)
  useEffect(() => {
    if (palette !== "liquid-glass") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduced) return;

    const hosts = new Set<HTMLElement>();
    const timers = new Set<number>();

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = (e.target as HTMLElement | null)?.closest?.(
        ".bg-solid, .drawer-cta, .feed-controls button, .feed-view-switch button, .channel-nav button, .workspace-rail nav button",
      ) as HTMLElement | null;
      if (!target || target.hasAttribute("disabled")) return;
      const rect = target.getBoundingClientRect();
      const size = Math.max(rect.width, rect.height);
      const ripple = document.createElement("span");
      ripple.className = "lg-ripple";
      ripple.style.width = `${size}px`;
      ripple.style.height = `${size}px`;
      ripple.style.left = `${e.clientX - rect.left - size / 2}px`;
      ripple.style.top = `${e.clientY - rect.top - size / 2}px`;
      target.classList.add("lg-ripple-host");
      hosts.add(target);
      target.append(ripple);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        ripple.remove();
        if (!target.querySelector(".lg-ripple")) {
          target.classList.remove("lg-ripple-host");
          hosts.delete(target);
        }
        timers.delete(timerId);
      };
      ripple.addEventListener("animationend", cleanup, { once: true });
      const timerId = window.setTimeout(cleanup, 650);
      timers.add(timerId);
    };
    document.addEventListener("pointerdown", onDown, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onDown);
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      for (const host of hosts) {
        host.querySelectorAll(".lg-ripple").forEach((n) => n.remove());
        host.classList.remove("lg-ripple-host");
      }
      hosts.clear();
    };
  }, [palette]);

  // 3. Scroll-linked glass depth & reading progress bar (targeted elements only; never invalidates :root)
  useEffect(() => {
    if (palette !== "liquid-glass") return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const depth = Math.min(1, Math.max(0, y / 160)).toFixed(3);
      const progress = Math.min(1, Math.max(0, y / max)).toFixed(4);
      const scrolled = y > 12;

      document.querySelectorAll<HTMLElement>(".feed-toolbar, header.sticky").forEach((bar) => {
        bar.style.setProperty("--lg-scroll-depth", depth);
        if (scrolled) {
          if (bar.dataset.scrolled !== "true") bar.dataset.scrolled = "true";
        } else if (bar.dataset.scrolled !== undefined) {
          delete bar.dataset.scrolled;
        }
      });
      document.querySelectorAll<HTMLElement>(".iris-progress").forEach((rail) => {
        rail.style.setProperty("--lg-scroll-progress", progress);
        rail.style.setProperty("--lg-scroll-depth", depth);
      });
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(sync);
    };
    sync();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      document.querySelectorAll<HTMLElement>(".feed-toolbar, header.sticky").forEach((bar) => {
        bar.style.removeProperty("--lg-scroll-depth");
        delete bar.dataset.scrolled;
      });
      document.querySelectorAll<HTMLElement>(".iris-progress").forEach((rail) => {
        rail.style.removeProperty("--lg-scroll-progress");
        rail.style.removeProperty("--lg-scroll-depth");
      });
    };
  }, [palette, routeKey]);

  // 4. WebGL2 Fluid Shader backdrop (highp / 0.55× / 24fps / contextlost recovery) or fresh 2D Canvas fallback
  useEffect(() => {
    if (palette !== "liquid-glass") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const getCfg = () => (themeRef.current === "dark" ? SHADER_DARK : SHADER_LIGHT);

    if (!useCanvas2d) {
      let gl: WebGL2RenderingContext | null = null;
      try {
        gl = canvas.getContext("webgl2", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          powerPreference: "low-power",
        });
      } catch {
        gl = null;
      }

      if (!gl) {
        setUseCanvas2d(true);
        return;
      }

      let program: WebGLProgram | null = null;
      let vs: WebGLShader | null = null;
      let fs: WebGLShader | null = null;
      let buf: WebGLBuffer | null = null;
      let locs: UniformLocations | null = null;
      let contextLost = false;

      const initPipeline = (): boolean => {
        if (!gl) return false;
        vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
        fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
        program = vs && fs ? gl.createProgram() : null;
        if (!vs || !fs || !program) {
          if (program) gl.deleteProgram(program);
          if (vs) gl.deleteShader(vs);
          if (fs) gl.deleteShader(fs);
          program = null; vs = null; fs = null;
          return false;
        }
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          gl.deleteProgram(program);
          gl.deleteShader(vs);
          gl.deleteShader(fs);
          program = null; vs = null; fs = null;
          return false;
        }
        gl.useProgram(program);
        buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const posLoc = gl.getAttribLocation(program, "a_position");
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

        locs = {
          uTime: gl.getUniformLocation(program, "u_time"),
          uRes: gl.getUniformLocation(program, "u_resolution"),
          uC1: gl.getUniformLocation(program, "u_c1"),
          uC2: gl.getUniformLocation(program, "u_c2"),
          uC3: gl.getUniformLocation(program, "u_c3"),
          uC4: gl.getUniformLocation(program, "u_c4"),
          uC5: gl.getUniformLocation(program, "u_c5"),
          uScale: gl.getUniformLocation(program, "u_scale"),
          uOffset: gl.getUniformLocation(program, "u_offset"),
          uGrain: gl.getUniformLocation(program, "u_grain"),
          uLightPos: gl.getUniformLocation(program, "u_lightPos"),
          uLightColor: gl.getUniformLocation(program, "u_lightColor"),
          uLightCore: gl.getUniformLocation(program, "u_lightCore"),
          uLightHalo: gl.getUniformLocation(program, "u_lightHalo"),
          uVignette: gl.getUniformLocation(program, "u_vignette"),
          uBottomFade: gl.getUniformLocation(program, "u_bottomFade"),
          uBloomThreshold: gl.getUniformLocation(program, "u_bloomThreshold"),
          uBloomRange: gl.getUniformLocation(program, "u_bloomRange"),
          uBloomStrength: gl.getUniformLocation(program, "u_bloomStrength"),
        };
        uploadPaletteUniforms(gl, locs, getCfg());
        return true;
      };

      const releasePipeline = () => {
        if (!gl) return;
        if (buf) gl.deleteBuffer(buf);
        if (program) gl.deleteProgram(program);
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        buf = null; program = null; vs = null; fs = null; locs = null;
      };

      if (!initPipeline()) {
        // 同一 canvas 已绑定 webgl2，切换 React key 挂载新 canvas 走 2D 回落
        setUseCanvas2d(true);
        return;
      }

      const resize = () => {
        if (!gl || !locs || contextLost) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const w = Math.max(1, Math.round(window.innerWidth * dpr * SCALE));
        const h = Math.max(1, Math.round(window.innerHeight * dpr * SCALE));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        gl.viewport(0, 0, w, h);
        gl.uniform2f(locs.uRes, w, h);
      };

      const start = performance.now();
      const drawFrame = (tSec: number) => {
        if (!gl || !locs || contextLost) return;
        gl.uniform1f(locs.uTime, tSec);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      };

      resize();
      drawFrame(0);
      canvas.dataset.renderer = "webgl2";

      refreshThemeRef.current = () => {
        if (!gl || !locs || contextLost) return;
        uploadPaletteUniforms(gl, locs, getCfg());
        drawFrame(reduced ? 0 : (performance.now() - start) / 1000);
      };

      let raf = 0;
      let lastDraw = 0;
      let paused = reduced || document.hidden || !document.hasFocus();

      const loop = (now: number) => {
        if (paused || contextLost) {
          raf = 0;
          return;
        }
        if (now - lastDraw >= FRAME_INTERVAL_MS) {
          lastDraw = now;
          drawFrame((now - start) / 1000);
        }
        raf = window.requestAnimationFrame(loop);
      };

      const syncPause = () => {
        paused = reduced || document.hidden || !document.hasFocus();
        if (!paused && !contextLost && !raf) raf = window.requestAnimationFrame(loop);
      };
      const onBlur = () => {
        paused = true;
      };
      const onFocus = () => {
        if (reduced || document.hidden) return;
        paused = false;
        if (!contextLost && !raf) raf = window.requestAnimationFrame(loop);
      };
      const onResize = () => {
        resize();
        drawFrame(reduced ? 0 : (performance.now() - start) / 1000);
      };
      const onContextLost = (e: Event) => {
        e.preventDefault();
        contextLost = true;
        if (raf) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
      };
      const onContextRestored = () => {
        contextLost = false;
        if (!initPipeline()) {
          setUseCanvas2d(true);
          return;
        }
        resize();
        drawFrame(reduced ? 0 : (performance.now() - start) / 1000);
        syncPause();
      };

      if (!paused) raf = window.requestAnimationFrame(loop);
      document.addEventListener("visibilitychange", syncPause);
      window.addEventListener("blur", onBlur);
      window.addEventListener("focus", onFocus);
      window.addEventListener("resize", onResize);
      canvas.addEventListener("webglcontextlost", onContextLost);
      canvas.addEventListener("webglcontextrestored", onContextRestored);

      return () => {
        refreshThemeRef.current = null;
        if (raf) window.cancelAnimationFrame(raf);
        document.removeEventListener("visibilitychange", syncPause);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("resize", onResize);
        canvas.removeEventListener("webglcontextlost", onContextLost);
        canvas.removeEventListener("webglcontextrestored", onContextRestored);
        releasePipeline();
      };
    }

    // Silent fallback: fresh 2D Canvas radial fluid lobes
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    canvas.dataset.renderer = "canvas2d";
    let w = 0;
    let h = 0;
    const resize = () => {
      w = Math.max(1, Math.round(window.innerWidth * SCALE));
      h = Math.max(1, Math.round(window.innerHeight * SCALE));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };
    const draw = (tSec: number) => {
      const isDark = themeRef.current === "dark";
      const cfg = getCfg();
      ctx.fillStyle = cfg.bgHex;
      ctx.fillRect(0, 0, w, h);
      const maxDim = Math.max(w, h);
      for (const lobe of FALLBACK_LOBES) {
        const cx = (lobe.x + Math.sin(tSec * lobe.vx + lobe.phase) * 0.14) * w;
        const cy = (lobe.y + Math.cos(tSec * lobe.vy + lobe.phase) * 0.12) * h;
        const radius = lobe.r * maxDim * (1 + Math.sin(tSec * 0.18 + lobe.phase) * 0.06);
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        grad.addColorStop(0, isDark ? lobe.darkColor : lobe.lightColor);
        grad.addColorStop(0.58, isDark ? "rgba(24, 24, 28, 0.04)" : "rgba(255, 255, 255, 0.16)");
        grad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);
      }
    };
    resize();
    draw(0);
    const start = performance.now();
    refreshThemeRef.current = () => {
      draw(reduced ? 0 : (performance.now() - start) / 1000);
    };

    if (reduced) {
      const onResizeStatic = () => {
        resize();
        draw(0);
      };
      window.addEventListener("resize", onResizeStatic);
      return () => {
        refreshThemeRef.current = null;
        window.removeEventListener("resize", onResizeStatic);
      };
    }

    let raf = 0;
    let lastDraw = 0;
    let paused = document.hidden || !document.hasFocus();
    const loop = (now: number) => {
      if (paused) {
        raf = 0;
        return;
      }
      if (now - lastDraw >= FRAME_INTERVAL_MS) {
        lastDraw = now;
        draw((now - start) / 1000);
      }
      raf = window.requestAnimationFrame(loop);
    };
    const syncPause = () => {
      paused = document.hidden || !document.hasFocus();
      if (!paused && !raf) raf = window.requestAnimationFrame(loop);
    };
    const onBlur = () => {
      paused = true;
    };
    const onFocus = () => {
      if (document.hidden) return;
      paused = false;
      if (!raf) raf = window.requestAnimationFrame(loop);
    };
    const onResize = () => {
      resize();
      draw((performance.now() - start) / 1000);
    };
    if (!paused) raf = window.requestAnimationFrame(loop);
    document.addEventListener("visibilitychange", syncPause);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("resize", onResize);
    return () => {
      refreshThemeRef.current = null;
      if (raf) window.cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", syncPause);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("resize", onResize);
    };
  }, [palette, useCanvas2d]);

  if (palette !== "liquid-glass") return null;
  return (
    <canvas
      key={useCanvas2d ? "canvas2d" : "webgl2"}
      ref={canvasRef}
      aria-hidden="true"
      className="fluid-aura-canvas"
    />
  );
}
