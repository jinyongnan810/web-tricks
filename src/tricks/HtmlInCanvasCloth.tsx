import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  Sparkles,
  MousePointer,
  RotateCcw,
  Layers,
  Info,
  CheckCircle2,
  Send,
  ShieldCheck,
  Activity,
  SlidersHorizontal,
  FileText,
  Pencil,
} from "lucide-react";

/* -------------------------------------------------------------------------- */
/*                                Types & Presets                             */
/* -------------------------------------------------------------------------- */

interface FormFields {
  name: string;
  email: string;
  material: string;
  tension: number;
  message: string;
}

interface ClothParticle {
  x: number;
  y: number;
  z: number;
  oldX: number;
  oldY: number;
  oldZ: number;
  pinned: boolean;
  u: number;
  v: number;
}

interface ClothConstraint {
  p1: number;
  p2: number;
  restLength: number;
}

interface TouchRipple {
  cx: number;
  cy: number;
  startTime: number;
  strength: number;
}

interface MaterialPreset {
  name: string;
  color: [number, number, number];
  stiffness: number;
  damping: number;
  gravity: number;
  specular: number;
}

interface NativeSupport {
  hasDrawElementImage: boolean;
  hasContentDrawable: boolean;
  isChromium: boolean;
}

const MATERIAL_PRESETS: Record<string, MaterialPreset> = {
  silk: {
    name: "Silk Satin",
    color: [0.18, 0.22, 0.38],
    stiffness: 0.88,
    damping: 0.985,
    gravity: 0.0003,
    specular: 64.0,
  },
  canvas: {
    name: "Heavy Canvas",
    color: [0.16, 0.2, 0.28],
    stiffness: 0.96,
    damping: 0.95,
    gravity: 0.0007,
    specular: 12.0,
  },
  velvet: {
    name: "Cyber Velvet",
    color: [0.22, 0.16, 0.35],
    stiffness: 0.92,
    damping: 0.965,
    gravity: 0.0005,
    specular: 32.0,
  },
  banner: {
    name: "Suspended Banner",
    color: [0.12, 0.25, 0.32],
    stiffness: 0.98,
    damping: 0.97,
    gravity: 0.0004,
    specular: 24.0,
  },
};

const COLS = 22;
const ROWS = 16;
const CLOTH_WIDTH = 2.4;
const CLOTH_HEIGHT = 1.8;
const CARD_BASE_WIDTH = 1024;
const CARD_BASE_HEIGHT = 768;

/* -------------------------------------------------------------------------- */
/*                            WebGL Shaders & Helpers                         */
/* -------------------------------------------------------------------------- */

const vsSource = `
  attribute vec3 aPosition;
  attribute vec2 aTexCoord;
  attribute vec3 aNormal;

  uniform mat4 uProjection;
  uniform mat4 uModelView;

  varying vec2 vTexCoord;
  varying vec3 vNormal;
  varying vec3 vPosition;

  void main() {
    vTexCoord = aTexCoord;
    vNormal = aNormal;
    vPosition = aPosition;
    gl_Position = uProjection * uModelView * vec4(aPosition, 1.0);
  }
`;

const fsSource = `
  precision mediump float;

  varying vec2 vTexCoord;
  varying vec3 vNormal;
  varying vec3 vPosition;

  uniform sampler2D uSampler;
  uniform vec3 uLightDir;
  uniform vec3 uBaseColor;
  uniform float uSpecularPower;
  uniform float uLightIntensity;
  uniform float uClothWeave;

  void main() {
    vec4 texColor = texture2D(uSampler, vTexCoord);
    vec3 norm = normalize(vNormal);

    // Double-sided lighting: flip normal for back-facing fragments
    if (!gl_FrontFacing) {
      norm = -norm;
    }

    // Key Directional Light from top-right-front
    vec3 keyLightDir = normalize(uLightDir);
    float keyDiff = max(dot(norm, keyLightDir), 0.0);

    // Soft secondary fill light from top-left-front for gentle contouring
    vec3 fillLightDir = normalize(vec3(-0.45, 0.55, 0.65));
    float fillDiff = max(dot(norm, fillLightDir), 0.0) * 0.35;

    // View vector pointing towards camera along positive Z
    vec3 viewDir = vec3(0.0, 0.0, 1.0);
    vec3 halfDir = normalize(keyLightDir + viewDir);
    float spec = pow(max(dot(norm, halfDir), 0.0), uSpecularPower);

    // Procedural micro-thread weave
    float weave = 1.0;
    if (uClothWeave > 0.0) {
      float fx = sin(vTexCoord.x * 280.0);
      float fy = cos(vTexCoord.y * 280.0);
      weave = 1.0 + 0.03 * (fx * fy);
    }

    // Front: texture color; Back: silky fabric backing
    vec3 baseFabric = uBaseColor * 0.85;
    vec3 surfaceColor = mix(baseFabric * 0.45, texColor.rgb, texColor.a);
    if (!gl_FrontFacing) {
      surfaceColor = baseFabric;
    }

    vec3 ambient = vec3(0.32, 0.35, 0.42) * surfaceColor;
    vec3 diffuse = (keyDiff + fillDiff) * surfaceColor * uLightIntensity;
    vec3 specular = vec3(spec * 0.35 * (uSpecularPower / 32.0));

    vec3 finalColor = (ambient + diffuse) * weave + specular;
    gl_FragColor = vec4(finalColor, 1.0);
  }
`;

function createShader(
  gl: WebGLRenderingContext,
  type: number,
  src: string,
): WebGLShader | null {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.error("Shader compile error:", gl.getShaderInfoLog(s));
    gl.deleteShader(s);
    return null;
  }
  return s;
}

function createProgram(
  gl: WebGLRenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = createShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = createShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;

  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);

  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error("Program link error:", gl.getProgramInfoLog(prog));
    return null;
  }
  return prog;
}

/* -------------------------------------------------------------------------- */
/*                               Subcomponents                                */
/* -------------------------------------------------------------------------- */

interface ClothCardProps {
  mode: "interactive" | "texture-source";
  formFields: FormFields;
  setFormFields?: React.Dispatch<React.SetStateAction<FormFields>>;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
  isSubmittingPulse?: boolean;
  domRef?: RefObject<HTMLDivElement | null>;
  scale?: number;
}

/**
 * Shared Form Card Component:
 * Used both as the live HTML DOM inside <canvas content="drawable"> for WebGL texture sampling,
 * and as the stationary interactive form in Normal Form mode.
 * Guarantees 100% pixel-identical visual consistency between modes without code duplication.
 */
function ClothCard({
  mode,
  formFields,
  setFormFields,
  onSubmit,
  isSubmittingPulse = false,
  domRef,
  scale = 1.0,
}: ClothCardProps) {
  const isInteractive = mode === "interactive";

  return (
    <div
      ref={isInteractive ? undefined : domRef}
      id={isInteractive ? undefined : "cloth-dom-source"}
      style={{
        width: `${CARD_BASE_WIDTH}px`,
        height: `${CARD_BASE_HEIGHT}px`,
        transform: isInteractive ? `scale(${scale})` : undefined,
        transformOrigin: "center center",
        boxSizing: "border-box",
        padding: "44px 72px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        background:
          "linear-gradient(155deg, #18182e 0%, #0c1222 50%, #070913 100%)",
        color: "#f8fafc",
        borderRadius: "28px",
        border: "4px solid rgba(129, 140, 248, 0.65)",
        boxShadow: isInteractive
          ? "0 25px 60px -15px rgba(0, 0, 0, 0.8), 0 0 50px rgba(99, 102, 241, 0.25)"
          : undefined,
        fontFamily:
          "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        flexShrink: 0,
      }}
      {...(!isInteractive ? ({ drawable: "" } as Record<string, string>) : {})}
    >
      <div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            marginBottom: "16px",
          }}
        >
          <div>
            <h1
              style={{
                color: "#818cf8",
                fontSize: "38px",
                fontWeight: 800,
                margin: "0 0 6px 0",
                letterSpacing: "1px",
              }}
            >
              HTML IN CANVAS
            </h1>
            <p style={{ color: "#cbd5e1", fontSize: "19px", margin: 0 }}>
              Live Accessible Form on Interactive 3D Fabric
            </p>
          </div>
          <div
            style={{
              padding: "8px 18px",
              borderRadius: "20px",
              background: "rgba(16, 185, 129, 0.2)",
              border: "1.5px solid #34d399",
              color: "#34d399",
              fontSize: "16px",
              fontWeight: "bold",
            }}
          >
            ● DOM Inside &lt;canvas&gt;
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <div
            style={{
              display: "inline-block",
              padding: "6px 14px",
              borderRadius: "8px",
              background: "rgba(99, 102, 241, 0.25)",
              border: "1.5px solid #6366f1",
              color: "#a5b4fc",
              fontSize: "15px",
              fontFamily: "monospace",
            }}
          >
            &lt;canvas content=&quot;drawable&quot;&gt;
          </div>
          <span style={{ fontSize: "14px", color: "#94a3b8" }}>
            💡 Touch, tug &amp; ripple 3D fabric • Switch to Normal Form to edit
            inputs
          </span>
        </div>
      </div>

      <form
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          justifyContent: "space-between",
          marginTop: "16px",
          marginBottom: "4px",
        }}
        onSubmit={onSubmit}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "20px",
          }}
        >
          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "6px",
              }}
            >
              <label
                htmlFor={isInteractive ? "normal-name" : undefined}
                style={{
                  fontSize: "15px",
                  fontWeight: "bold",
                  color: "#94a3b8",
                  letterSpacing: "0.5px",
                }}
              >
                USER NAME
              </label>
            </div>
            {isInteractive ? (
              <input
                id="normal-name"
                name="name"
                type="text"
                required
                value={formFields.name}
                onChange={(e) =>
                  setFormFields?.((prev) => ({ ...prev, name: e.target.value }))
                }
                style={{
                  width: "100%",
                  padding: "14px 18px",
                  background: "rgba(15, 23, 42, 0.8)",
                  border: "2px solid #475569",
                  borderRadius: "12px",
                  color: "#ffffff",
                  fontSize: "20px",
                  fontWeight: 600,
                  boxSizing: "border-box",
                  outline: "none",
                  minHeight: "56px",
                }}
                className="focus:border-sky-400 focus:shadow-[0_0_16px_rgba(56,189,248,0.5)] transition-all placeholder-slate-500"
                placeholder="e.g. Alex Rivers"
              />
            ) : (
              <div
                style={{
                  padding: "14px 18px",
                  background: "rgba(15, 23, 42, 0.8)",
                  border: "2px solid #475569",
                  borderRadius: "12px",
                  color: "#ffffff",
                  fontSize: "20px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  minHeight: "56px",
                }}
              >
                <span>{formFields.name || "Alex Rivers"}</span>
              </div>
            )}
          </div>

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "6px",
              }}
            >
              <label
                htmlFor={isInteractive ? "normal-email" : undefined}
                style={{
                  fontSize: "15px",
                  fontWeight: "bold",
                  color: "#94a3b8",
                  letterSpacing: "0.5px",
                }}
              >
                WORK EMAIL
              </label>
            </div>
            {isInteractive ? (
              <input
                id="normal-email"
                name="email"
                type="email"
                required
                value={formFields.email}
                onChange={(e) =>
                  setFormFields?.((prev) => ({
                    ...prev,
                    email: e.target.value,
                  }))
                }
                style={{
                  width: "100%",
                  padding: "14px 18px",
                  background: "rgba(15, 23, 42, 0.8)",
                  border: "2px solid #475569",
                  borderRadius: "12px",
                  color: "#ffffff",
                  fontSize: "20px",
                  fontWeight: 600,
                  boxSizing: "border-box",
                  outline: "none",
                  minHeight: "56px",
                }}
                className="focus:border-sky-400 focus:shadow-[0_0_16px_rgba(56,189,248,0.5)] transition-all placeholder-slate-500"
                placeholder="alex@creative-canvas.org"
              />
            ) : (
              <div
                style={{
                  padding: "14px 18px",
                  background: "rgba(15, 23, 42, 0.8)",
                  border: "2px solid #475569",
                  borderRadius: "12px",
                  color: "#ffffff",
                  fontSize: "20px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  minHeight: "56px",
                }}
              >
                <span>{formFields.email || "alex@creative-canvas.org"}</span>
              </div>
            )}
          </div>
        </div>

        <div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "6px",
            }}
          >
            <label
              style={{ fontSize: "15px", fontWeight: "bold", color: "#94a3b8" }}
            >
              MATERIAL PRESET &amp; TACTILE TENSION
            </label>
            <span style={{ fontSize: "13px", color: "#94a3b8" }}>
              Cloth physics preset:
            </span>
          </div>

          {/* Material Preset Pills */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, 1fr)",
              gap: "10px",
              marginBottom: "8px",
            }}
          >
            {Object.entries(MATERIAL_PRESETS).map(([key, item]) => {
              const isSelected = formFields.material === key;
              if (isInteractive) {
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() =>
                      setFormFields?.((prev) => ({ ...prev, material: key }))
                    }
                    style={{
                      padding: "6px 10px",
                      borderRadius: "10px",
                      background: isSelected
                        ? "rgba(99, 102, 241, 0.45)"
                        : "rgba(30, 41, 59, 0.7)",
                      border: isSelected
                        ? "2px solid #818cf8"
                        : "1.5px solid #475569",
                      boxShadow: isSelected
                        ? "0 0 12px rgba(129, 140, 248, 0.4)"
                        : "none",
                      color: isSelected ? "#ffffff" : "#94a3b8",
                      fontSize: "13px",
                      fontWeight: isSelected ? "bold" : "normal",
                      textAlign: "center",
                      cursor: "pointer",
                    }}
                    className="hover:border-indigo-400 transition-all"
                  >
                    {item.name}
                  </button>
                );
              }
              return (
                <div
                  key={key}
                  style={{
                    padding: "6px 10px",
                    borderRadius: "10px",
                    background: isSelected
                      ? "rgba(99, 102, 241, 0.45)"
                      : "rgba(30, 41, 59, 0.7)",
                    border: isSelected
                      ? "2px solid #818cf8"
                      : "1.5px solid #475569",
                    boxShadow: isSelected
                      ? "0 0 12px rgba(129, 140, 248, 0.4)"
                      : "none",
                    color: isSelected ? "#ffffff" : "#94a3b8",
                    fontSize: "13px",
                    fontWeight: isSelected ? "bold" : "normal",
                    textAlign: "center",
                  }}
                >
                  {item.name}
                </div>
              );
            })}
          </div>

          {/* Tension Slider */}
          <div style={{ position: "relative" }}>
            <div
              style={{
                position: "relative",
                height: "24px",
                background: "#334155",
                borderRadius: "12px",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${formFields.tension}%`,
                  height: "100%",
                  background: "linear-gradient(90deg, #4f46e5, #38bdf8)",
                  borderRadius: "12px",
                  transition: isInteractive
                    ? "width 0.08s ease-out"
                    : undefined,
                }}
              />
            </div>
            {isInteractive && (
              <input
                type="range"
                min="20"
                max="100"
                value={formFields.tension}
                onChange={(e) =>
                  setFormFields?.((prev) => ({
                    ...prev,
                    tension: Number(e.target.value),
                  }))
                }
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: "100%",
                  opacity: 0,
                  cursor: "pointer",
                  margin: 0,
                }}
                aria-label="Fabric tension slider"
              />
            )}
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginTop: "6px",
              fontSize: "16px",
              color: "#38bdf8",
              fontFamily: "monospace",
              fontWeight: "bold",
            }}
          >
            <span>PRESET: {formFields.material.toUpperCase()}</span>
            <span>TENSION: {formFields.tension}%</span>
          </div>
        </div>

        <div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "6px",
            }}
          >
            <label
              htmlFor={isInteractive ? "normal-message" : undefined}
              style={{ fontSize: "15px", fontWeight: "bold", color: "#94a3b8" }}
            >
              INTERACTIVE TACTILE NOTE
            </label>
          </div>
          {isInteractive ? (
            <textarea
              id="normal-message"
              name="message"
              rows={3}
              value={formFields.message}
              onChange={(e) =>
                setFormFields?.((prev) => ({
                  ...prev,
                  message: e.target.value,
                }))
              }
              style={{
                width: "100%",
                padding: "16px 18px",
                background: "rgba(15, 23, 42, 0.9)",
                border: "2px solid rgba(99, 102, 241, 0.8)",
                borderRadius: "14px",
                color: "#f8fafc",
                fontSize: "20px",
                minHeight: "80px",
                lineHeight: 1.4,
                boxSizing: "border-box",
                outline: "none",
                resize: "none",
              }}
              className="focus:border-sky-400 focus:shadow-[0_0_18px_rgba(56,189,248,0.45)] transition-all placeholder-slate-500"
              placeholder="Type anything to see it mapped onto the 3D fabric..."
            />
          ) : (
            <div
              style={{
                padding: "16px 18px",
                background: "rgba(15, 23, 42, 0.9)",
                border: "2px solid rgba(99, 102, 241, 0.8)",
                borderRadius: "14px",
                color: "#f8fafc",
                fontSize: "20px",
                minHeight: "80px",
                lineHeight: 1.4,
              }}
            >
              <span>{formFields.message}</span>
            </div>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: "8px",
          }}
        >
          <button
            type={isInteractive ? "submit" : "button"}
            style={{
              padding: "16px 36px",
              background: isSubmittingPulse
                ? "linear-gradient(90deg, #10b981, #06b6d4)"
                : "linear-gradient(90deg, #4f46e5, #0284c7)",
              border: "none",
              borderRadius: "14px",
              color: "#ffffff",
              fontSize: "20px",
              fontWeight: "bold",
              boxShadow: isSubmittingPulse
                ? "0 0 24px rgba(16, 185, 129, 0.7)"
                : "0 4px 15px rgba(79, 70, 229, 0.4)",
              cursor: isInteractive ? "pointer" : "default",
              display: "flex",
              alignItems: "center",
              gap: "10px",
            }}
            className={
              isInteractive
                ? "hover:brightness-110 active:scale-[0.98] transition-all"
                : undefined
            }
          >
            <span>
              {isSubmittingPulse
                ? "✓ SUBMITTED & RIPPLED!"
                : "SEND TOUCH & RIPPLE"}
            </span>
          </button>
          <span style={{ color: "#cbd5e1", fontSize: "16px" }}>
            Drag or Touch Cloth to Poke &amp; Ripple
          </span>
        </div>
      </form>
    </div>
  );
}

interface ClothHeaderProps {
  isClothMode: boolean;
  setIsClothMode: (val: boolean) => void;
  viewMode: "fabric" | "debug";
  setViewMode: (val: "fabric" | "debug") => void;
  showControlDrawer: boolean;
  setShowControlDrawer: React.Dispatch<React.SetStateAction<boolean>>;
  nativeSupport: NativeSupport;
  onOpenSpecModal: () => void;
  onTriggerClothRipple: () => void;
}

/**
 * Top Navigation & Capability Status Bar for the HTML-in-Canvas simulation.
 */
function ClothHeader({
  isClothMode,
  setIsClothMode,
  viewMode,
  setViewMode,
  showControlDrawer,
  setShowControlDrawer,
  nativeSupport,
  onOpenSpecModal,
  onTriggerClothRipple,
}: ClothHeaderProps) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 bg-slate-900/90 backdrop-blur-md border-b border-slate-800 z-20">
      <div className="flex items-center gap-3">
        <div className="flex items-center justify-center w-10 h-10 rounded-xl bg-indigo-500/10 border border-indigo-500/30 text-indigo-400">
          <Sparkles className="w-5 h-5 animate-pulse" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-base font-semibold text-white tracking-wide">
              HTML in Canvas: Interactive Cloth Touch
            </h1>
            <span className="px-2 py-0.5 text-xs font-mono font-medium rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
              WICG canvas-html
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Live accessible DOM form projected onto a real-time Verlet cloth
            physics simulation
          </p>
        </div>
      </div>

      {/* Feature Detection Pill & Action Controls */}
      <div className="flex items-center gap-2">
        {/* Mode Toggle: Normal Flat Form vs 3D Cloth */}
        <div className="flex items-center bg-slate-800/80 p-0.5 rounded-lg border border-slate-700/60 text-xs">
          <button
            type="button"
            onClick={() => setIsClothMode(false)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-all font-medium cursor-pointer ${
              !isClothMode
                ? "bg-indigo-600 text-white shadow"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Normal Form</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setIsClothMode(true);
              onTriggerClothRipple();
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-all font-medium cursor-pointer ${
              isClothMode
                ? "bg-indigo-600 text-white shadow"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>3D Cloth</span>
          </button>
        </div>

        {/* View mode toggle (Fabric vs Wireframe) in Cloth Mode */}
        {isClothMode && (
          <div className="flex items-center bg-slate-800/80 p-0.5 rounded-lg border border-slate-700/60 text-xs">
            <button
              type="button"
              onClick={() => setViewMode("fabric")}
              className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                viewMode === "fabric"
                  ? "bg-indigo-600 text-white font-medium shadow"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              Fabric
            </button>
            <button
              type="button"
              onClick={() => setViewMode("debug")}
              className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                viewMode === "debug"
                  ? "bg-indigo-600 text-white font-medium shadow"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              Wireframe
            </button>
          </div>
        )}

        {/* Sidebar Toggle Button in Cloth Mode */}
        {isClothMode && (
          <button
            type="button"
            onClick={() => setShowControlDrawer((prev) => !prev)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs border transition-colors cursor-pointer ${
              showControlDrawer
                ? "bg-indigo-600/30 text-indigo-200 border-indigo-500/40"
                : "bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Sidebar {showControlDrawer ? "On" : "Off"}</span>
          </button>
        )}

        {/* Native HTML-in-Canvas Detection Status */}
        <div
          className={`hidden sm:flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono border transition-colors ${
            nativeSupport.hasDrawElementImage
              ? "bg-emerald-950/60 text-emerald-300 border-emerald-700/60"
              : "bg-indigo-950/50 text-indigo-300 border-indigo-700/50"
          }`}
          title={
            nativeSupport.hasDrawElementImage
              ? "Native ctx.drawElementImage() detected!"
              : "Standard browser runtime. DOM-to-WebGL cloth active."
          }
        >
          {nativeSupport.hasDrawElementImage ? (
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <Activity className="w-3.5 h-3.5 text-indigo-400" />
          )}
          <span>
            {nativeSupport.hasDrawElementImage
              ? "Chrome Native"
              : "DOM Subtree"}
          </span>
        </div>

        <button
          type="button"
          onClick={onOpenSpecModal}
          className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 border border-slate-700 transition-colors cursor-pointer"
        >
          <Info className="w-3.5 h-3.5 text-slate-400" />
          <span className="hidden sm:inline">Spec Info</span>
        </button>
      </div>
    </header>
  );
}

interface ClothSidebarProps {
  formFields: FormFields;
  setFormFields: React.Dispatch<React.SetStateAction<FormFields>>;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  onTriggerRipple: (cx?: number, cy?: number, strength?: number) => void;
}

/**
 * Sidebar Form Drawer for 3D Cloth Mode:
 * Provides direct controls while in 3D physics mode to manipulate material properties and trigger ripples.
 */
function ClothSidebar({
  formFields,
  setFormFields,
  onSubmit,
  onTriggerRipple,
}: ClothSidebarProps) {
  return (
    <section
      className="p-6 border-b lg:border-b-0 lg:border-r border-slate-800 flex flex-col justify-between bg-slate-900/90 w-full lg:w-80 shrink-0 overflow-y-auto"
      aria-label="Sidebar Form Controls"
    >
      <div>
        <div className="flex items-center justify-between mb-4">
          <span className="text-xs font-mono font-medium text-indigo-400 uppercase tracking-wider flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5" />
            Sidebar Controls
          </span>
          <span className="text-[11px] font-mono text-slate-500">
            drawable sync
          </span>
        </div>

        <form onSubmit={onSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="cloth-name-sidebar"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Your Name <span className="text-indigo-400">*</span>
            </label>
            <input
              id="cloth-name-sidebar"
              name="name"
              type="text"
              required
              value={formFields.name}
              onChange={(e) =>
                setFormFields((prev) => ({ ...prev, name: e.target.value }))
              }
              className="w-full px-3 py-2 bg-slate-800/90 border border-slate-700 rounded-lg text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
          </div>

          <div>
            <label
              htmlFor="cloth-email-sidebar"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Work Email <span className="text-indigo-400">*</span>
            </label>
            <input
              id="cloth-email-sidebar"
              name="email"
              type="email"
              required
              value={formFields.email}
              onChange={(e) =>
                setFormFields((prev) => ({ ...prev, email: e.target.value }))
              }
              className="w-full px-3 py-2 bg-slate-800/90 border border-slate-700 rounded-lg text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all"
            />
          </div>

          <div>
            <label
              htmlFor="cloth-material-sidebar"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Cloth Material Preset
            </label>
            <select
              id="cloth-material-sidebar"
              name="material"
              value={formFields.material}
              onChange={(e) => {
                setFormFields((prev) => ({
                  ...prev,
                  material: e.target.value,
                }));
                onTriggerRipple(0, 0, 0.5);
              }}
              className="w-full px-3 py-2 bg-slate-800/90 border border-slate-700 rounded-lg text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all cursor-pointer"
            >
              {Object.entries(MATERIAL_PRESETS).map(([key, item]) => (
                <option
                  key={key}
                  value={key}
                  className="bg-slate-900 text-slate-100"
                >
                  {item.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex justify-between items-center mb-1">
              <label
                htmlFor="cloth-tension-sidebar"
                className="text-xs font-medium text-slate-300"
              >
                Tactile Tension: {formFields.tension}%
              </label>
            </div>
            <input
              id="cloth-tension-sidebar"
              name="tension"
              type="range"
              min="20"
              max="100"
              value={formFields.tension}
              onChange={(e) => {
                setFormFields((prev) => ({
                  ...prev,
                  tension: Number(e.target.value),
                }));
                onTriggerRipple(0, 0, 0.3);
              }}
              className="w-full h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-indigo-500"
            />
          </div>

          <div>
            <label
              htmlFor="cloth-message-sidebar"
              className="block text-xs font-medium text-slate-300 mb-1"
            >
              Tactile Feedback Note
            </label>
            <textarea
              id="cloth-message-sidebar"
              name="message"
              rows={3}
              value={formFields.message}
              onChange={(e) =>
                setFormFields((prev) => ({ ...prev, message: e.target.value }))
              }
              className="w-full px-3 py-2 bg-slate-800/90 border border-slate-700 rounded-lg text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-all resize-none"
            />
          </div>

          <button
            type="submit"
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white font-medium text-sm shadow-lg shadow-indigo-600/20 active:scale-[0.98] transition-all cursor-pointer"
          >
            <Send className="w-4 h-4" />
            <span>Ripple Fabric</span>
          </button>
        </form>
      </div>

      <div className="pt-4 border-t border-slate-800 text-[11px] text-slate-400 space-y-1">
        <p className="flex items-center gap-1.5 text-indigo-300 font-medium">
          <MousePointer className="w-3.5 h-3.5" />
          Direct Cloth Gestures:
        </p>
        <p>• Click or touch cloth to poke</p>
        <p>• Drag any vertex to tug &amp; release</p>
      </div>
    </section>
  );
}

interface ClothQuickControlsProps {
  onEditMode: () => void;
  onPokeCloth: () => void;
  onResetGrid: () => void;
  particleCount: { cols: number; rows: number };
  submissionFeedback: string | null;
}

/**
 * Floating Quick Controls and Status Indicators over the 3D Cloth stage.
 */
function ClothQuickControls({
  onEditMode,
  onPokeCloth,
  onResetGrid,
  particleCount,
  submissionFeedback,
}: ClothQuickControlsProps) {
  return (
    <>
      {/* Submission feedback toast banner inside canvas */}
      {submissionFeedback && (
        <div
          className="absolute top-5 left-1/2 -translate-x-1/2 z-30 max-w-lg w-[90%] px-4 py-3 rounded-xl bg-emerald-950/95 border border-emerald-500/60 text-emerald-200 text-xs sm:text-sm font-medium shadow-2xl backdrop-blur-md flex items-center gap-3 animate-fade-in"
          role="status"
          aria-live="polite"
        >
          <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
          <span>{submissionFeedback}</span>
        </div>
      )}

      {/* Floating Canvas Quick Controls Bar */}
      <div className="absolute bottom-5 left-1/2 -translate-x-1/2 z-20 flex flex-wrap items-center justify-center gap-2 px-3.5 py-2 rounded-full bg-slate-900/85 backdrop-blur-md border border-slate-700/80 shadow-2xl text-xs text-slate-300">
        <button
          type="button"
          onClick={onEditMode}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-indigo-300 hover:text-white border border-indigo-500/30 font-medium transition-colors cursor-pointer"
        >
          <Pencil className="w-3.5 h-3.5" />
          <span>Edit Form (Normal Mode)</span>
        </button>
        <div className="h-3 w-px bg-slate-700 mx-0.5 hidden sm:block" />
        <button
          type="button"
          onClick={onPokeCloth}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 transition-colors cursor-pointer"
        >
          <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
          <span>Poke Cloth</span>
        </button>
        <button
          type="button"
          onClick={onResetGrid}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
          <span>Reset Grid</span>
        </button>
        <div className="h-3 w-px bg-slate-700 mx-0.5 hidden sm:block" />
        <span className="text-[11px] font-mono text-slate-400 hidden sm:inline">
          {particleCount.cols}×{particleCount.rows} particles
        </span>
      </div>

      {/* Floating Badge on Canvas indicating 3D Cloth Physics */}
      <div className="absolute top-4 right-4 z-20 pointer-events-none hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900/80 backdrop-blur-md border border-slate-700/80 text-[11px] font-mono text-slate-300 shadow-xl transition-all">
        <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
        <span className="font-medium">3D Cloth Physics Active</span>
      </div>
    </>
  );
}

interface ClothSpecModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Technical Spec & Architecture Explanation Modal dialog.
 */
function ClothSpecModal({ isOpen, onClose }: ClothSpecModalProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
    >
      <div className="relative w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 overflow-hidden">
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-indigo-400">
              <Info className="w-5 h-5" />
            </div>
            <div>
              <h2
                id="modal-title"
                className="text-base font-semibold text-white"
              >
                Chrome HTML-in-Canvas Architecture
              </h2>
              <p className="text-xs text-slate-400">
                WICG Standardization Proposal &amp; WebGL/WebGPU Integration
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label="Close dialog"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 space-y-4 text-xs text-slate-300 leading-relaxed max-h-[60vh] overflow-y-auto pr-2">
          <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/60 space-y-2">
            <h3 className="font-semibold text-indigo-300 text-sm">
              1. The Core Breakthrough
            </h3>
            <p>
              Traditionally, canvas rendering is an inaccessible &quot;black
              box&quot; of raw pixels. Developers were forced to choose between
              rich 3D GPU effects and accessible HTML forms. With{" "}
              <strong>HTML-in-Canvas</strong>, the browser treats DOM subtrees
              as live paintable graphics sources.
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/60 space-y-2">
            <h3 className="font-semibold text-sky-300 text-sm">
              2. Spec Attributes &amp; APIs
            </h3>
            <ul className="list-disc list-inside space-y-1 text-slate-300">
              <li>
                <code className="text-sky-300 bg-slate-950 px-1 py-0.5 rounded">
                  &lt;canvas content=&quot;drawable&quot;&gt;
                </code>
                : Opts canvas descendants into regular browser layout and
                hit-testing instead of hidden fallback text.
              </li>
              <li>
                <code className="text-sky-300 bg-slate-950 px-1 py-0.5 rounded">
                  &lt;div drawable&gt;
                </code>
                : Marks a DOM element as an independent paint root.
              </li>
              <li>
                <code className="text-sky-300 bg-slate-950 px-1 py-0.5 rounded">
                  ctx.drawElementImage(element, x, y)
                </code>
                : 2D context method to paint the layout subtree.
              </li>
              <li>
                <code className="text-sky-300 bg-slate-950 px-1 py-0.5 rounded">
                  gl.texElementSubImage2D(...)
                </code>
                : WebGL texture upload directly from the DOM.
              </li>
            </ul>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-800/50 border border-slate-700/60 space-y-2">
            <h3 className="font-semibold text-emerald-300 text-sm">
              3. Chrome Implementation Status
            </h3>
            <p>
              Available in Chrome Canary / Chromium builds via Origin Trial and
              the experimental flag:
            </p>
            <div className="p-2 bg-slate-950 rounded-lg font-mono text-emerald-400 select-all border border-slate-800">
              chrome://flags/#canvas-draw-element
            </div>
            <p className="text-slate-400">
              This demo detects feature availability at runtime and smoothly
              provides an ultra-fast WebGL fallback texture when running on
              browsers without the flag enabled.
            </p>
          </div>
        </div>

        <div className="mt-5 pt-4 border-t border-slate-800 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs transition-colors cursor-pointer"
          >
            Close Spec Explorer
          </button>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Main Component                               */
/* -------------------------------------------------------------------------- */

/**
 * HTML in Canvas: Interactive 3D Cloth Touch Simulation
 *
 * Demonstrates the WICG HTML-in-Canvas standard (<canvas content="drawable">):
 * Rendering live, accessible DOM subtrees directly as high-performance WebGL
 * texture projections mapped onto real-time Verlet particle cloth physics.
 */
export default function HtmlInCanvasCloth() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const domSourceRef = useRef<HTMLDivElement | null>(null);

  // Application view state
  const [isClothMode, setIsClothMode] = useState(false);
  const [showControlDrawer, setShowControlDrawer] = useState(false);
  const [viewMode, setViewMode] = useState<"fabric" | "debug">("fabric");
  const [showSpecModal, setShowSpecModal] = useState(false);
  const [submissionFeedback, setSubmissionFeedback] = useState<string | null>(
    null,
  );

  // Measure stage dimensions dynamically so Normal Form and 3D Cloth share 100% pixel matching
  const [stageDimensions, setStageDimensions] = useState({
    width: 1000,
    height: 600,
  });
  const cameraDistRef = useRef<number>(3.2);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setStageDimensions({ width, height });
        }
      }
    });

    ro.observe(stage);
    return () => ro.disconnect();
  }, []);

  // Compute exact on-screen bounds and camera distance for seamless size parity between modes
  const stageWidth = Math.max(
    320,
    stageDimensions.width - (showControlDrawer && isClothMode ? 320 : 0),
  );
  const stageHeight = Math.max(320, stageDimensions.height);
  const clothMeshAspect = CLOTH_WIDTH / CLOTH_HEIGHT; // 4:3
  const availableMaxW = stageWidth - 48;
  const availableMaxH = stageHeight - 48;

  let clothDisplayWidth = availableMaxW;
  let clothDisplayHeight = clothDisplayWidth / clothMeshAspect;
  if (clothDisplayHeight > availableMaxH) {
    clothDisplayHeight = availableMaxH;
    clothDisplayWidth = clothDisplayHeight * clothMeshAspect;
  }

  const cardScale = Math.min(
    clothDisplayWidth / CARD_BASE_WIDTH,
    clothDisplayHeight / CARD_BASE_HEIGHT,
    1.0,
  );
  const focalLength = 1 / Math.tan((22.5 * Math.PI) / 180);
  const targetD = Math.max(
    1.8,
    Math.min(6.0, (0.9 * focalLength * stageHeight) / clothDisplayHeight),
  );

  useEffect(() => {
    cameraDistRef.current = targetD;
  }, [targetD]);

  // Chrome HTML-in-Canvas native detection state (computed lazily on mount)
  const [nativeSupport] = useState<NativeSupport>(() => ({
    hasDrawElementImage:
      typeof CanvasRenderingContext2D !== "undefined" &&
      "drawElementImage" in CanvasRenderingContext2D.prototype,
    hasContentDrawable:
      typeof HTMLCanvasElement !== "undefined" &&
      "content" in HTMLCanvasElement.prototype,
    isChromium:
      typeof navigator !== "undefined" &&
      /Chrome|Chromium|Edg/.test(navigator.userAgent),
  }));

  // Interactive form controls state
  const [formFields, setFormFields] = useState<FormFields>({
    name: "Alex Rivers",
    email: "alex@creative-canvas.org",
    material: "silk",
    tension: 70,
    message: "Touching and typing directly deforms this live cloth texture!",
  });

  const [canvasCursor, setCanvasCursor] = useState<string>("grab");
  const [isSubmittingPulse, setIsSubmittingPulse] = useState(false);

  // Cloth physics state references
  const particlesRef = useRef<ClothParticle[]>([]);
  const constraintsRef = useRef<ClothConstraint[]>([]);
  const ripplesRef = useRef<TouchRipple[]>([]);
  const isInteractingRef = useRef(false);
  const pointerPosRef = useRef({
    x: 0,
    y: 0,
    active: false,
    dragging: false,
    dragParticleIdx: -1,
  });
  const isSkippedDueToContentVisibilityRef = useRef(false);

  // WebGL context & pipeline references
  const glRef = useRef<WebGLRenderingContext | null>(null);
  const glProgramRef = useRef<WebGLProgram | null>(null);
  const textureRef = useRef<WebGLTexture | null>(null);
  const posBufferRef = useRef<WebGLBuffer | null>(null);
  const uvBufferRef = useRef<WebGLBuffer | null>(null);
  const normBufferRef = useRef<WebGLBuffer | null>(null);
  const indexBufferRef = useRef<WebGLBuffer | null>(null);
  const indexCountRef = useRef(0);

  /**
   * Initializes the 2D particle grid and spring constraint topology.
   */
  const initClothMesh = useCallback(() => {
    const particles: ClothParticle[] = [];
    const constraints: ClothConstraint[] = [];

    const dx = CLOTH_WIDTH / (COLS - 1);
    const dy = CLOTH_HEIGHT / (ROWS - 1);

    // Generate cloth particle mesh centered in world space
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const x = (c / (COLS - 1) - 0.5) * CLOTH_WIDTH;
        const y = (0.5 - r / (ROWS - 1)) * CLOTH_HEIGHT;
        const z = 0;

        // Pin the top-left and top-right corner particles
        const pinned = r === 0 && (c === 0 || c === COLS - 1);

        particles.push({
          x,
          y,
          z,
          oldX: x,
          oldY: y,
          oldZ: z,
          pinned,
          u: c / (COLS - 1),
          v: r / (ROWS - 1),
        });
      }
    }

    const getIndex = (col: number, row: number) => row * COLS + col;

    // 1. Structural constraints (horizontal and vertical neighbors)
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (c < COLS - 1) {
          constraints.push({
            p1: getIndex(c, r),
            p2: getIndex(c + 1, r),
            restLength: dx,
          });
        }
        if (r < ROWS - 1) {
          constraints.push({
            p1: getIndex(c, r),
            p2: getIndex(c, r + 1),
            restLength: dy,
          });
        }
      }
    }

    // 2. Shear constraints (diagonal neighbors)
    const diagDist = Math.hypot(dx, dy);
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        constraints.push({
          p1: getIndex(c, r),
          p2: getIndex(c + 1, r + 1),
          restLength: diagDist,
        });
        constraints.push({
          p1: getIndex(c + 1, r),
          p2: getIndex(c, r + 1),
          restLength: diagDist,
        });
      }
    }

    // 3. Bending constraints (distance-2 neighbors)
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (c < COLS - 2) {
          constraints.push({
            p1: getIndex(c, r),
            p2: getIndex(c + 2, r),
            restLength: dx * 2,
          });
        }
        if (r < ROWS - 2) {
          constraints.push({
            p1: getIndex(c, r),
            p2: getIndex(c, r + 2),
            restLength: dy * 2,
          });
        }
      }
    }

    // Pre-relax gravity sag so cloth starts at calm rest
    for (let step = 0; step < 40; step++) {
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        if (!p.pinned) p.y -= 0.003;
      }
      for (let c = 0; c < constraints.length; c++) {
        const { p1, p2, restLength } = constraints[c];
        const pt1 = particles[p1];
        const pt2 = particles[p2];
        const cx = pt2.x - pt1.x;
        const cy = pt2.y - pt1.y;
        const cz = pt2.z - pt1.z;
        const dist = Math.hypot(cx, cy, cz);
        if (dist > 0.00001) {
          const diff = ((dist - restLength) / dist) * 0.5 * 0.8;
          if (!pt1.pinned) {
            pt1.x += cx * diff;
            pt1.y += cy * diff;
            pt1.z += cz * diff;
          }
          if (!pt2.pinned) {
            pt2.x -= cx * diff;
            pt2.y -= cy * diff;
            pt2.z -= cz * diff;
          }
        }
      }
    }

    for (let i = 0; i < particles.length; i++) {
      particles[i].oldX = particles[i].x;
      particles[i].oldY = particles[i].y;
      particles[i].oldZ = particles[i].z;
    }

    particlesRef.current = particles;
    constraintsRef.current = constraints;
  }, []);

  /**
   * Trigger an expanding ripple impulse across the cloth when user pokes or clicks.
   */
  const triggerRipple = useCallback((cx = 0, cy = 0, strength = 0.35) => {
    ripplesRef.current.push({
      cx,
      cy,
      startTime: performance.now(),
      strength,
    });
    if (ripplesRef.current.length > 5) {
      ripplesRef.current.shift();
    }
  }, []);

  /**
   * Renders the real DOM subtree built inside <canvas content="drawable"> into the WebGL texture.
   */
  const updateFormTexture = useCallback(() => {
    const gl = glRef.current;
    const tex = textureRef.current;
    const domEl = domSourceRef.current;
    const canvas = canvasRef.current;
    if (!gl || !tex || !domEl) return;

    let targetWidth = 1024;
    let targetHeight = 768;

    if (
      canvas &&
      typeof (
        canvas as unknown as {
          getElementImageDefaultSize?: (el: HTMLElement) => {
            width: number;
            height: number;
          };
        }
      ).getElementImageDefaultSize === "function"
    ) {
      try {
        const size = (
          canvas as unknown as {
            getElementImageDefaultSize: (el: HTMLElement) => {
              width: number;
              height: number;
            };
          }
        ).getElementImageDefaultSize(domEl);
        if (size && size.width > 0 && size.height > 0) {
          targetWidth = Math.ceil(size.width);
          targetHeight = Math.ceil(size.height);
        }
      } catch {
        // Fallback to 1024x768
      }
    }

    // 1. Native WICG HTML-in-Canvas WebGL path
    if ("texElementSubImage2D" in gl) {
      try {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          targetWidth,
          targetHeight,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
        (
          gl as unknown as {
            texElementSubImage2D: (
              target: number,
              level: number,
              x: number,
              y: number,
              el: HTMLElement,
            ) => void;
          }
        ).texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, domEl);
        return;
      } catch {
        // Fall back to SVG foreignObject rasterization
      }
    }

    // 2. High-fidelity DOM Subtree Rasterization via SVG foreignObject
    const html = new XMLSerializer().serializeToString(domEl);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${targetWidth}" height="${targetHeight}">
      <foreignObject width="100%" height="100%">
        <div xmlns="http://www.w3.org/1999/xhtml" style="width: 100%; height: 100%;">
          ${html}
        </div>
      </foreignObject>
    </svg>`;

    const img = new Image();
    img.onload = () => {
      if (!glRef.current || !textureRef.current) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    };
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }, []);

  /**
   * Initializes WebGL shader program, buffers, and textures.
   */
  const initWebGL = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl", {
      alpha: false,
      antialias: true,
      depth: true,
    });
    if (!gl) {
      console.warn("WebGL not supported.");
      return;
    }
    glRef.current = gl;

    const program = createProgram(gl, vsSource, fsSource);
    if (!program) return;
    glProgramRef.current = program;

    // Create and initialize buffers
    posBufferRef.current = gl.createBuffer();
    uvBufferRef.current = gl.createBuffer();
    normBufferRef.current = gl.createBuffer();
    indexBufferRef.current = gl.createBuffer();

    // UV coordinates buffer
    const uvs: number[] = [];
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        uvs.push(c / (COLS - 1), r / (ROWS - 1));
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBufferRef.current);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);

    // CCW triangle indices buffer
    const indices: number[] = [];
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const i0 = r * COLS + c;
        const i1 = r * COLS + (c + 1);
        const i2 = (r + 1) * COLS + c;
        const i3 = (r + 1) * COLS + (c + 1);
        indices.push(i0, i2, i1);
        indices.push(i1, i2, i3);
      }
    }
    indexCountRef.current = indices.length;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBufferRef.current);
    gl.bufferData(
      gl.ELEMENT_ARRAY_BUFFER,
      new Uint16Array(indices),
      gl.STATIC_DRAW,
    );

    // Texture storage
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1024,
      768,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );

    textureRef.current = tex;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
  }, []);

  /**
   * Verlet integration step and constraint relaxation.
   */
  const stepPhysics = useCallback(() => {
    const particles = particlesRef.current;
    const constraints = constraintsRef.current;
    if (particles.length === 0) return;

    const preset =
      MATERIAL_PRESETS[formFields.material] || MATERIAL_PRESETS.silk;
    const userTensionRatio = formFields.tension / 100;
    const effectiveStiffness =
      preset.stiffness * (0.6 + userTensionRatio * 0.8);
    const damping = preset.damping;
    const gravity = preset.gravity;

    const {
      x: mx,
      y: my,
      active: mActive,
      dragging: mDragging,
      dragParticleIdx,
    } = pointerPosRef.current;

    // 1. Verlet Integration
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (p.pinned) continue;

      if (mDragging && dragParticleIdx === i) {
        p.x = mx;
        p.y = my;
        p.z = 0.2;
        p.oldX = mx;
        p.oldY = my;
        p.oldZ = 0.2;
        continue;
      }

      const vx = (p.x - p.oldX) * damping;
      const vy = (p.y - p.oldY) * damping;
      const vz = (p.z - p.oldZ) * damping;

      p.oldX = p.x;
      p.oldY = p.y;
      p.oldZ = p.z;

      p.x += vx;
      p.y += vy - gravity;
      p.z += vz;

      // Soft indentation on hover
      if (mActive) {
        const dx = p.x - mx;
        const dy = p.y - my;
        const distSq = dx * dx + dy * dy;
        const touchRadiusSq = 0.42 * 0.42;
        if (distSq < touchRadiusSq) {
          const factor = 1 - Math.sqrt(distSq) / 0.42;
          p.z -= factor * 0.015;
        }
      }

      // Expanding ripples
      const now = performance.now();
      for (const ripple of ripplesRef.current) {
        const elapsed = (now - ripple.startTime) / 1000;
        if (elapsed < 1.8) {
          const rx = p.x - ripple.cx;
          const ry = p.y - ripple.cy;
          const rDist = Math.hypot(rx, ry);
          const waveFront = elapsed * 1.5;
          const diff = Math.abs(rDist - waveFront);
          if (diff < 0.28) {
            const amp =
              (1 - elapsed / 1.8) *
              ripple.strength *
              Math.cos(diff * Math.PI * 4);
            p.z += amp * 0.025;
          }
        }
      }
    }

    // 2. Constraint relaxation
    const iterations = 5;
    for (let iter = 0; iter < iterations; iter++) {
      for (let c = 0; c < constraints.length; c++) {
        const { p1, p2, restLength } = constraints[c];
        const pt1 = particles[p1];
        const pt2 = particles[p2];

        const dx = pt2.x - pt1.x;
        const dy = pt2.y - pt1.y;
        const dz = pt2.z - pt1.z;
        const dist = Math.hypot(dx, dy, dz);

        if (dist > 0.00001) {
          const diff = ((dist - restLength) / dist) * 0.5 * effectiveStiffness;
          const offX = dx * diff;
          const offY = dy * diff;
          const offZ = dz * diff;

          if (!pt1.pinned) {
            pt1.x += offX;
            pt1.y += offY;
            pt1.z += offZ;
          }
          if (!pt2.pinned) {
            pt2.x -= offX;
            pt2.y -= offY;
            pt2.z -= offZ;
          }
        }
      }
    }
  }, [formFields.material, formFields.tension]);

  /**
   * Calculates smooth vertex normals for dynamic lighting and specular reflections.
   */
  const computeNormals = useCallback(() => {
    const particles = particlesRef.current;
    const normals = new Float32Array(particles.length * 3);

    const addTriangleNormal = (i0: number, i1: number, i2: number) => {
      const p0 = particles[i0];
      const p1 = particles[i1];
      const p2 = particles[i2];

      const ax = p1.x - p0.x;
      const ay = p1.y - p0.y;
      const az = p1.z - p0.z;

      const bx = p2.x - p0.x;
      const by = p2.y - p0.y;
      const bz = p2.z - p0.z;

      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;

      normals[i0 * 3] += nx;
      normals[i0 * 3 + 1] += ny;
      normals[i0 * 3 + 2] += nz;

      normals[i1 * 3] += nx;
      normals[i1 * 3 + 1] += ny;
      normals[i1 * 3 + 2] += nz;

      normals[i2 * 3] += nx;
      normals[i2 * 3 + 1] += ny;
      normals[i2 * 3 + 2] += nz;
    };

    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const i0 = r * COLS + c;
        const i1 = r * COLS + (c + 1);
        const i2 = (r + 1) * COLS + c;
        const i3 = (r + 1) * COLS + (c + 1);
        addTriangleNormal(i0, i2, i1);
        addTriangleNormal(i1, i2, i3);
      }
    }

    for (let i = 0; i < particles.length; i++) {
      const idx = i * 3;
      const len = Math.hypot(normals[idx], normals[idx + 1], normals[idx + 2]);
      if (len > 0.0001) {
        normals[idx] /= len;
        normals[idx + 1] /= len;
        normals[idx + 2] /= len;
      } else {
        normals[idx + 2] = 1;
      }
    }

    return normals;
  }, []);

  /**
   * Core rendering frame executor.
   */
  const renderFrame = useCallback(() => {
    if (isSkippedDueToContentVisibilityRef.current) return;

    const gl = glRef.current;
    const prog = glProgramRef.current;
    const canvas = canvasRef.current;
    const particles = particlesRef.current;

    if (gl && prog && canvas && particles.length > 0) {
      stepPhysics();

      if (
        canvas.width !== canvas.clientWidth ||
        canvas.height !== canvas.clientHeight
      ) {
        canvas.width = canvas.clientWidth;
        canvas.height = canvas.clientHeight;
        gl.viewport(0, 0, canvas.width, canvas.height);
      }

      gl.clearColor(0.06, 0.09, 0.16, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      gl.useProgram(prog);

      // Vertex positions buffer
      const posArray = new Float32Array(particles.length * 3);
      for (let i = 0; i < particles.length; i++) {
        posArray[i * 3] = particles[i].x;
        posArray[i * 3 + 1] = particles[i].y;
        posArray[i * 3 + 2] = particles[i].z;
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, posBufferRef.current);
      gl.bufferData(gl.ARRAY_BUFFER, posArray, gl.DYNAMIC_DRAW);

      const posLoc = gl.getAttribLocation(prog, "aPosition");
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 0, 0);

      // Vertex normals buffer
      const normalArray = computeNormals();
      gl.bindBuffer(gl.ARRAY_BUFFER, normBufferRef.current);
      gl.bufferData(gl.ARRAY_BUFFER, normalArray, gl.DYNAMIC_DRAW);

      const normLoc = gl.getAttribLocation(prog, "aNormal");
      gl.enableVertexAttribArray(normLoc);
      gl.vertexAttribPointer(normLoc, 3, gl.FLOAT, false, 0, 0);

      // UV buffer
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBufferRef.current);
      const uvLoc = gl.getAttribLocation(prog, "aTexCoord");
      gl.enableVertexAttribArray(uvLoc);
      gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0);

      // Perspective projection
      const aspect = canvas.width / canvas.height;
      const fov = (45 * Math.PI) / 180;
      const f = 1.0 / Math.tan(fov / 2);
      const near = 0.1;
      const far = 100.0;
      const rangeInv = 1.0 / (near - far);

      const projMat = new Float32Array([
        f / aspect,
        0,
        0,
        0,
        0,
        f,
        0,
        0,
        0,
        0,
        (near + far) * rangeInv,
        -1,
        0,
        0,
        near * far * rangeInv * 2,
        0,
      ]);

      const currentD = cameraDistRef.current || 3.2;
      const mvMat = new Float32Array([
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        -currentD,
        1,
      ]);

      const uProjLoc = gl.getUniformLocation(prog, "uProjection");
      const uMvLoc = gl.getUniformLocation(prog, "uModelView");
      gl.uniformMatrix4fv(uProjLoc, false, projMat);
      gl.uniformMatrix4fv(uMvLoc, false, mvMat);

      // Material uniforms
      const preset =
        MATERIAL_PRESETS[formFields.material] || MATERIAL_PRESETS.silk;
      const uLightDirLoc = gl.getUniformLocation(prog, "uLightDir");
      const uBaseColorLoc = gl.getUniformLocation(prog, "uBaseColor");
      const uSpecLoc = gl.getUniformLocation(prog, "uSpecularPower");
      const uIntensityLoc = gl.getUniformLocation(prog, "uLightIntensity");
      const uWeaveLoc = gl.getUniformLocation(prog, "uClothWeave");

      gl.uniform3f(uLightDirLoc, 0.35, 0.65, 0.75);
      gl.uniform3f(
        uBaseColorLoc,
        preset.color[0],
        preset.color[1],
        preset.color[2],
      );
      gl.uniform1f(uSpecLoc, preset.specular);
      gl.uniform1f(uIntensityLoc, 1.15);
      gl.uniform1f(uWeaveLoc, 1.0);

      // Bind Texture
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textureRef.current);
      const uSamplerLoc = gl.getUniformLocation(prog, "uSampler");
      gl.uniform1i(uSamplerLoc, 0);

      // Draw elements
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBufferRef.current);
      if (viewMode === "debug") {
        gl.drawElements(gl.LINES, indexCountRef.current, gl.UNSIGNED_SHORT, 0);
      } else {
        gl.drawElements(
          gl.TRIANGLES,
          indexCountRef.current,
          gl.UNSIGNED_SHORT,
          0,
        );
      }
    }
  }, [computeNormals, formFields.material, stepPhysics, viewMode]);

  // Initializes cloth mesh, WebGL context, initial texture on mount
  useEffect(() => {
    initClothMesh();
    initWebGL();
    updateFormTexture();

    const canvas = canvasRef.current;
    const handlePaint = () => updateFormTexture();
    if (canvas) canvas.addEventListener("paint", handlePaint);

    return () => {
      if (canvas) canvas.removeEventListener("paint", handlePaint);
    };
  }, [initClothMesh, initWebGL, updateFormTexture]);

  // Render loop when in 3D Cloth Mode
  useEffect(() => {
    if (!isClothMode) return;

    updateFormTexture();

    let animationFrameId: number;
    const loop = () => {
      renderFrame();
      animationFrameId = requestAnimationFrame(loop);
    };
    animationFrameId = requestAnimationFrame(loop);

    return () => cancelAnimationFrame(animationFrameId);
  }, [isClothMode, renderFrame, updateFormTexture]);

  /**
   * Accessible form submit handling.
   */
  const triggerSubmit = useCallback(() => {
    setIsClothMode(true);
    triggerRipple(0, 0, 0.85);
    setIsSubmittingPulse(true);
    setSubmissionFeedback(
      `✓ Form submitted! 3D Cloth Physics activated for "${formFields.name}" (${formFields.material.toUpperCase()})`,
    );
    setTimeout(() => updateFormTexture(), 50);
    setTimeout(() => setIsSubmittingPulse(false), 2500);
    setTimeout(() => setSubmissionFeedback(null), 5000);
  }, [formFields.material, formFields.name, triggerRipple, updateFormTexture]);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    triggerSubmit();
  };

  useEffect(() => {
    updateFormTexture();
  }, [formFields, isSubmittingPulse, updateFormTexture]);

  // Background content visibility optimization
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleStateChange = (e: Event) => {
      const skipped = (e as { skipped?: boolean }).skipped;
      isSkippedDueToContentVisibilityRef.current = Boolean(skipped);
    };

    container.addEventListener(
      "contentvisibilityautostatechange",
      handleStateChange,
    );

    const isContentVisibilitySupported =
      "contentVisibility" in document.documentElement.style;
    let observer: IntersectionObserver | null = null;

    if (!isContentVisibilitySupported) {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            isSkippedDueToContentVisibilityRef.current = !entry.isIntersecting;
          }
        },
        { rootMargin: "150px" },
      );
      observer.observe(container);
    }

    return () => {
      container.removeEventListener(
        "contentvisibilityautostatechange",
        handleStateChange,
      );
      if (observer) observer.disconnect();
    };
  }, []);

  /**
   * Projects screen pointer coordinates to 3D world space at the cloth plane (Z = 0).
   */
  const getCanvasClothCoords = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const nx = (clientX - rect.left) / rect.width;
      const ny = (clientY - rect.top) / rect.height;

      const currentD = cameraDistRef.current || 3.2;
      const aspect = rect.width / rect.height;
      const frustumHeight = 2 * Math.tan((45 * Math.PI) / 360) * currentD;
      const frustumWidth = frustumHeight * aspect;

      const wx = (nx - 0.5) * frustumWidth;
      const wy = (0.5 - ny) * frustumHeight;

      return { wx, wy };
    },
    [],
  );

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const coords = getCanvasClothCoords(e.clientX, e.clientY);
    if (!coords) return;
    const { wx, wy } = coords;

    pointerPosRef.current.x = wx;
    pointerPosRef.current.y = wy;
    pointerPosRef.current.active = true;

    setCanvasCursor(pointerPosRef.current.dragging ? "grabbing" : "grab");
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    isInteractingRef.current = true;
    pointerPosRef.current.dragging = true;

    const coords = getCanvasClothCoords(e.clientX, e.clientY);
    if (!coords) return;
    const { wx, wy } = coords;

    pointerPosRef.current.x = wx;
    pointerPosRef.current.y = wy;

    const particles = particlesRef.current;
    let minD = Infinity;
    let closestIdx = -1;

    for (let i = 0; i < particles.length; i++) {
      const d = Math.hypot(particles[i].x - wx, particles[i].y - wy);
      if (d < minD) {
        minD = d;
        closestIdx = i;
      }
    }

    if (minD < 0.45) {
      pointerPosRef.current.dragParticleIdx = closestIdx;
      triggerRipple(wx, wy, 0.45);
    } else {
      triggerRipple(wx, wy, 0.35);
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    try {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
    isInteractingRef.current = false;
    pointerPosRef.current.dragging = false;
    pointerPosRef.current.dragParticleIdx = -1;
    setCanvasCursor("grab");
  };

  const handlePointerLeave = () => {
    pointerPosRef.current.active = false;
    pointerPosRef.current.dragging = false;
    pointerPosRef.current.dragParticleIdx = -1;
    setCanvasCursor("grab");
  };

  return (
    <div
      ref={containerRef}
      className="relative flex flex-col w-full min-h-[820px] bg-slate-950 text-slate-100 rounded-2xl overflow-hidden border border-slate-800 shadow-2xl"
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: "auto none auto 820px",
      }}
    >
      {/* Top Navigation & Status Bar */}
      <ClothHeader
        isClothMode={isClothMode}
        setIsClothMode={setIsClothMode}
        viewMode={viewMode}
        setViewMode={setViewMode}
        showControlDrawer={showControlDrawer}
        setShowControlDrawer={setShowControlDrawer}
        nativeSupport={nativeSupport}
        onOpenSpecModal={() => setShowSpecModal(true)}
        onTriggerClothRipple={() => triggerRipple(0, 0, 0.7)}
      />

      {/* Main Interactive Stage */}
      <div
        ref={stageRef}
        className="relative flex-1 min-h-[640px] flex items-center justify-center overflow-hidden"
      >
        {/* Layer 1: 3D Cloth Canvas Stage (visible in Cloth Mode) */}
        <div
          className={`absolute inset-0 flex flex-col lg:flex-row overflow-hidden transition-opacity duration-300 ${
            isClothMode
              ? "opacity-100 pointer-events-auto z-10"
              : "opacity-0 pointer-events-none -z-10"
          }`}
          aria-hidden={!isClothMode}
        >
          {/* Optional Sidebar in Cloth Mode */}
          {showControlDrawer && (
            <ClothSidebar
              formFields={formFields}
              setFormFields={setFormFields}
              onSubmit={handleSubmit}
              onTriggerRipple={triggerRipple}
            />
          )}

          {/* 3D Cloth Simulation with HTML in Canvas */}
          <div className="relative flex-1 flex items-center justify-center bg-slate-950 overflow-hidden w-full h-full min-h-[580px]">
            {/* Background Ambient Glow */}
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(99,102,241,0.12)_0%,transparent_70%)] pointer-events-none" />

            {/* Real Canvas with WICG HTML-in-Canvas standard attribute content="drawable" */}
            <canvas
              ref={canvasRef}
              onPointerMove={handlePointerMove}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerUp}
              onPointerLeave={handlePointerLeave}
              style={{ cursor: canvasCursor }}
              className="w-full h-full min-h-[580px] touch-none z-10"
              role="img"
              aria-label="Interactive 3D cloth physics canvas demonstrating HTML-in-Canvas rendering"
              {...({ content: "drawable", "layout-subtree": "" } as Record<
                string,
                string
              >)}
            >
              {/* Live HTML DOM Subtree inside <canvas content="drawable"> */}
              <ClothCard
                mode="texture-source"
                formFields={formFields}
                domRef={domSourceRef}
                isSubmittingPulse={isSubmittingPulse}
              />
            </canvas>

            {/* Floating Quick Controls & Badges */}
            <ClothQuickControls
              onEditMode={() => setIsClothMode(false)}
              onPokeCloth={() => triggerRipple(0, 0, 0.65)}
              onResetGrid={initClothMesh}
              particleCount={{ cols: COLS, rows: ROWS }}
              submissionFeedback={submissionFeedback}
            />
          </div>
        </div>

        {/* Layer 2: Normal Flat Form (Stationary, 1:1 Pixel-Identical Size to 3D Cloth) */}
        <div
          className={`relative z-20 flex-1 flex items-center justify-center overflow-hidden transition-opacity duration-300 ${
            !isClothMode
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 pointer-events-none hidden"
          }`}
        >
          {/* Sizing wrapper matching the exact on-screen bounds of the 3D cloth */}
          <div
            style={{
              width: `${clothDisplayWidth}px`,
              height: `${clothDisplayHeight}px`,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              position: "relative",
              flexShrink: 0,
            }}
          >
            {/* The shared form card in interactive mode with identical scaling */}
            <ClothCard
              mode="interactive"
              formFields={formFields}
              setFormFields={setFormFields}
              onSubmit={handleSubmit}
              isSubmittingPulse={isSubmittingPulse}
              scale={cardScale}
            />
          </div>
        </div>
      </div>

      {/* Technical Spec & Architecture Explanation Modal */}
      <ClothSpecModal
        isOpen={showSpecModal}
        onClose={() => setShowSpecModal(false)}
      />
    </div>
  );
}
