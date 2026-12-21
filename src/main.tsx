import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { QuickLaunch } from "./components/QuickLaunch";

// The compact launcher runs in its own window and renders a lighter UI.
const isQuickWindow = window.location.hash === "#quick";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isQuickWindow ? <QuickLaunch /> : <App />}
  </StrictMode>
);
