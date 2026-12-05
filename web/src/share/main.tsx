/** Entry of the published meeting viewer (web/vite.share.config.ts). */
import "@fontsource-variable/inter";
import "@fontsource-variable/newsreader/opsz.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ShareData } from "../../../src/voice/publicTypes";
import "../styles.css";
import "./share.css";
import { ShareApp } from "./ShareApp";

const el = document.getElementById("meeting-data");
const root = document.getElementById("root");
if (el?.textContent && root) {
  const data = JSON.parse(el.textContent) as ShareData;
  createRoot(root).render(
    <StrictMode>
      <ShareApp data={data} />
    </StrictMode>,
  );
}
