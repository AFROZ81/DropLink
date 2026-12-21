import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DroppyPreview } from "./DroppyPreview";

const rootElement = document.getElementById("droppy-preview-root");
if (!rootElement) throw new Error("Droppy preview root element is missing.");

createRoot(rootElement).render(<StrictMode><DroppyPreview /></StrictMode>);
