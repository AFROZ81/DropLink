import { useState } from "react";
import { Droppy } from "../Droppy";
import { droppyPresetNames, type DroppyPreset } from "../droppyPresentation";

export function DroppyPreview() {
  const [preset, setPreset] = useState<DroppyPreset>("welcome");
  const [theme, setTheme] = useState<"daylight" | "midnight">("daylight");
  const [size, setSize] = useState(360);
  const [showSecond, setShowSecond] = useState(false);
  const [replayKey, setReplayKey] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(false);

  return (
    <main className="droppy-playground" data-theme={theme} data-demo-reduced={reducedMotion}>
      <div className="droppy-preview-shell">
        <header className="droppy-preview-header">
          <div><h1>Meet Droppy</h1><p>A vector character and motion playground</p></div>
          <span className="droppy-demo-notice">Visual demo — no session or transfer state</span>
        </header>
        <div className="droppy-preview-layout">
          <section className="droppy-preview-stage" aria-label="Droppy character preview">
            <Droppy preset={preset} className="droppy-preview-main-art" replayKey={replayKey} width={size} accessibility={{ mode: "meaningful", label: `Droppy in the ${preset} illustration pose` }} />
            {showSecond && <Droppy preset="neutral" className="droppy-preview-secondary" accessibility={{ mode: "meaningful", label: "A smaller neutral Droppy illustration" }} />}
            <span className="droppy-preview-stage-label">{preset}</span>
          </section>
          <aside className="droppy-preview-controls" aria-label="Character preview controls">
            <fieldset className="droppy-control-group"><legend>Presentation</legend><div className="droppy-preset-grid">
              {droppyPresetNames.map((name) => <button key={name} type="button" className="droppy-preset-button" aria-pressed={preset === name} onClick={() => setPreset(name)}>{capitalize(name)}</button>)}
            </div></fieldset>
            <fieldset className="droppy-control-group"><legend>Appearance</legend><div className="droppy-theme-row">
              <button type="button" className="droppy-theme-button" aria-pressed={theme === "daylight"} onClick={() => setTheme("daylight")}>Daylight</button>
              <button type="button" className="droppy-theme-button" aria-pressed={theme === "midnight"} onClick={() => setTheme("midnight")}>Midnight</button>
            </div></fieldset>
            <div className="droppy-control-group"><label className="droppy-control-label" htmlFor="droppy-size">Character size</label><div className="droppy-preview-row"><input id="droppy-size" type="range" min="220" max="400" step="10" value={size} onChange={(event) => setSize(Number(event.currentTarget.value))} /><output htmlFor="droppy-size">{size}px</output></div></div>
            <div className="droppy-control-group"><span className="droppy-control-label">Motion</span><div className="droppy-preview-row"><button type="button" className="droppy-preview-button" onClick={() => setReplayKey((value) => value + 1)}>Replay animation</button></div><label className="droppy-preview-row"><input type="checkbox" checked={reducedMotion} onChange={(event) => setReducedMotion(event.currentTarget.checked)} /> Demonstrate reduced motion</label><p className="droppy-preview-help">Reduced motion follows your system preference automatically; this control previews that presentation.</p></div>
            <label className="droppy-preview-row"><input type="checkbox" checked={showSecond} onChange={(event) => setShowSecond(event.currentTarget.checked)} /> Show a second instance</label>
          </aside>
        </div>
        <footer className="droppy-preview-footer"><span>Use Tab and Enter/Space to explore the controls.</span><span>SVG artwork only · No backend required</span></footer>
      </div>
    </main>
  );
}

function capitalize(value: string): string { return value[0]!.toUpperCase() + value.slice(1); }
