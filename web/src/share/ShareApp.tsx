/**
 * The published meeting page: the live whiteboard's Doc and Diagram, read-only, over the data the
 * site build embeds (src/voice/publicTypes.ts ShareData). Without a doc state it renders the
 * markdown doc, or says why there are no notes. The transcript is at the end, collapsible.
 */
import { ChevronRight, FileText } from "lucide-react";
import { Marked } from "marked";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ChangeEvent, DocState, Utterance } from "../../../src/core/types";
import { formatTs } from "../../../src/core/types";
import type { PublicLine, PublicMeta, ShareData } from "../../../src/voice/publicTypes";
import { Avatar, Doc, type DocSnapshot } from "../Doc";
import { shortTs } from "../format";

function useSystemTheme(): boolean {
  const mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
  const [dark, setDark] = useState(mq?.matches ?? false);
  useEffect(() => {
    if (!mq) return;
    const on = () => setDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [mq]);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  return dark;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Raw HTML in the markdown is shown as text: the doc is written from what people said.
const markdown = new Marked({ gfm: true });
markdown.use({ renderer: { html: (token) => escapeHtml(token.text) } });

export function renderMarkdown(md: string): string {
  return markdown.parse(md, { async: false });
}

function duration(sec: number | null): string | null {
  if (sec === null) return null;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

function dateOf(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Channel, duration and status for the line under the title. */
function MetaBits({ meta }: { meta: PublicMeta }) {
  const d = duration(meta.durationSec);
  const bits: ReactNode[] = [];
  if (meta.channel) bits.push(<span key="ch">#{meta.channel}</span>);
  if (d) bits.push(<span key="d">{d}</span>);
  if (meta.status === "failed") bits.push(<span key="f" className="share-warn">Incomplete</span>);
  return (
    <>
      {bits.map((b, i) => (
        <span key={i} className="share-bit">
          <span className="meta-sep" />
          {b}
        </span>
      ))}
    </>
  );
}

interface Group {
  speaker: string;
  t: number;
  lines: PublicLine[];
}

/** Consecutive lines of one speaker, split after a pause of a minute or more. */
function groups(lines: PublicLine[]): Group[] {
  const out: Group[] = [];
  for (const l of lines) {
    const last = out.at(-1);
    const prev = last?.lines.at(-1);
    if (last && prev && last.speaker === l.speaker && l.t - prev.end < 60) last.lines.push(l);
    else out.push({ speaker: l.speaker, t: l.t, lines: [l] });
  }
  return out;
}

function Transcript({ lines, open }: { lines: PublicLine[]; open: boolean }) {
  const list = useMemo(() => groups(lines), [lines]);
  if (!lines.length) return null;
  return (
    <details className="doc-section share-transcript" open={open}>
      <summary className="disclosure">
        <ChevronRight size={14} className="disclosure-chev" />
        <span className="section-title inline">Transcript</span>
        <span className="section-count">{lines.length}</span>
      </summary>
      <div className="share-transcript-body">
        {list.map((g) => (
          <div key={`${g.t}-${g.speaker}`} className="utt">
            <div className="utt-head">
              <span className="utt-speaker">{g.speaker}</span>
              <time>{shortTs(formatTs(g.t))}</time>
            </div>
            {g.lines.map((l) => (
              <p key={l.t} className="utt-text" lang={l.language ?? undefined}>
                {l.text}
              </p>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
}

function hasDoc(state: DocState | null): state is DocState {
  return !!state && (Object.keys(state.items ?? {}).length > 0 || Object.keys(state.components ?? {}).length > 0);
}

export function ShareApp({ data }: { data: ShareData }) {
  const dark = useSystemTheme();
  const { meta } = data;
  const state = data.state as DocState | null;
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);
  const recording = meta.status === "recording";
  const withDoc = hasDoc(state);

  useEffect(() => {
    document.title = recording ? `${meta.title} (recording)` : meta.title;
  }, [meta.title, recording]);

  const transcript = <Transcript lines={data.transcript} open={!withDoc && !data.doc} />;
  const snap: DocSnapshot | null = useMemo(() => {
    if (!hasDoc(state)) return null;
    const utterances: Utterance[] = data.transcript.map((l, idx) => ({ t: l.t, ts: formatTs(l.t), speaker: l.speaker, text: l.text, idx }));
    return {
      state,
      transcript: utterances,
      events: (data.events ?? []) as ChangeEvent[],
      createdAt: Date.parse(meta.startedAt),
      title: meta.title,
      status: "done",
      mode: "headless",
      readOnly: true,
    };
  }, [state, data.transcript, data.events, meta.startedAt, meta.title]);

  return (
    <div className="share">
      <header className="share-bar">
        <span className="share-brand">Meeting notes</span>
        <span className="grow" />
        {recording ? (
          <span className="live-pill share-live">
            <span className="share-live-dot" aria-hidden />
            Recording
          </span>
        ) : (
          <>
            {meta.files.doc && (
              <a className="share-link" href="doc.md" download>
                <FileText size={14} aria-hidden /> Notes (.md)
              </a>
            )}
            {meta.files.transcript && (
              <a className="share-link" href="transcript.md" download>
                <FileText size={14} aria-hidden /> Transcript (.md)
              </a>
            )}
          </>
        )}
      </header>
      {snap ? (
        <Doc
          snap={snap}
          fresh={{}}
          now={0}
          dark={dark}
          clock=""
          onEdit={async () => "This page is read-only"}
          focus={focus}
          onFocus={(id) => setFocus({ id, n: Date.now() })}
          editable={false}
          extraMeta={<MetaBits meta={meta} />}
          footer={transcript}
        />
      ) : (
        <article className="doc">
          <header className="doc-head">
            <h1 className="doc-title">{meta.title}</h1>
            <div className="meta">
              {meta.speakers.length > 0 && (
                <span className="meta-people" title={meta.speakers.join(", ")}>
                  <span className="avatars">
                    {meta.speakers.slice(0, 5).map((p) => (
                      <Avatar key={p} name={p} size={22} />
                    ))}
                  </span>
                  <span>
                    {meta.speakers.slice(0, 3).join(", ")}
                    {meta.speakers.length > 3 ? ` +${meta.speakers.length - 3}` : ""}
                  </span>
                </span>
              )}
              {meta.speakers.length > 0 && <span className="meta-sep" />}
              <span>{dateOf(meta.startedAt)}</span>
              <MetaBits meta={meta} />
            </div>
          </header>
          {recording ? (
            <section className="share-banner" role="status">
              <span className="share-live-dot" aria-hidden />
              <div>
                <b>Recording in progress.</b> The notes, the diagram and the transcript appear here when the meeting ends.
              </div>
            </section>
          ) : data.doc ? (
            <section className="share-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(data.doc) }} />
          ) : (
            <p className="empty-note">No notes for this meeting{meta.docNote ? `: ${meta.docNote}` : ""}.</p>
          )}
          {transcript}
        </article>
      )}
    </div>
  );
}
