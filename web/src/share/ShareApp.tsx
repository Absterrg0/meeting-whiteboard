/**
 * The published meeting page, in three tabs:
 *  - Summary (the default once the meeting is over): the end-of-meeting summary;
 *  - Whiteboard: the live whiteboard's Doc and Diagram, read-only, over the data the site build
 *    embeds (src/voice/publicTypes.ts ShareData), or the markdown doc without a doc state;
 *  - Transcript.
 * While the meeting is recording, the page polls the site's live view (./live.ts) and renders the
 * live doc, diagram and transcript with the same components; the final notes replace it when
 * their deploy is out.
 */
import { ChevronRight, FileText } from "lucide-react";
import { Marked } from "marked";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ChangeEvent, DocState, Utterance } from "../../../src/core/types";
import { formatTs } from "../../../src/core/types";
import { coverageNote, kindLabel, UNCONFIRMED, UNVERIFIED } from "../../../src/core/notesLabels";
import type { PublicEvidence, PublicLine, PublicMeta, PublicSummary, ShareData } from "../../../src/voice/publicTypes";
import { Avatar, Doc, type DocSnapshot } from "../Doc";
import { shortTs } from "../format";
import { useLiveMeeting, type LiveState } from "./live";
import { missingText } from "./missing";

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
  if (meta.missing) bits.push(<span key="m" className="share-warn">{missingText(meta.missing)}</span>);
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

function TranscriptLines({ lines }: { lines: PublicLine[] }) {
  const list = useMemo(() => groups(lines), [lines]);
  return (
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
  );
}

/** The transcript at the end of the markdown fallback, collapsible. */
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

type Tab = "summary" | "whiteboard" | "transcript";
const TABS: { id: Tab; label: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "whiteboard", label: "Whiteboard" },
  { id: "transcript", label: "Transcript" },
];

function tabFromHash(): Tab | null {
  const h = typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : "";
  return TABS.some((t) => t.id === h) ? (h as Tab) : null;
}

/** Title, people, date and status: the same header on every tab that is not the whiteboard. */
function PageHead({ meta, title, speakers }: { meta: PublicMeta; title: string; speakers: string[] }) {
  return (
    <header className="doc-head">
      <h1 className="doc-title">{title}</h1>
      <div className="meta">
        {speakers.length > 0 && (
          <span className="meta-people" title={speakers.join(", ")}>
            <span className="avatars">
              {speakers.slice(0, 5).map((p) => (
                <Avatar key={p} name={p} size={22} />
              ))}
            </span>
            <span>
              {speakers.slice(0, 3).join(", ")}
              {speakers.length > 3 ? ` +${speakers.length - 3}` : ""}
            </span>
          </span>
        )}
        {speakers.length > 0 && <span className="meta-sep" />}
        <span>{dateOf(meta.startedAt)}</span>
        <MetaBits meta={meta} />
      </div>
    </header>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <section className="sum-section">
      <h2 className="sum-h">{title}</h2>
      <ul className="sum-list">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </section>
  );
}

/** The transcript line behind a decision or an action item. `undefined`: a page from before notes carried evidence. */
function Evidence({ evidence }: { evidence: PublicEvidence | null | undefined }) {
  if (evidence === undefined) return null;
  if (evidence === null)
    return (
      <span className="sum-ev sum-ev-none" title="The notes cite a line for this that is not in the transcript. Check it before relying on it.">
        {UNVERIFIED}
      </span>
    );
  return (
    <span className="sum-ev">
      <span className="sum-ev-ts">{shortTs(evidence.ts)}</span>
      <span className="sum-ev-who">{evidence.speaker}</span>
      <q>{evidence.quote}</q>
    </span>
  );
}

/**
 * The notes written after the call. What a reader acts on comes first: action items, decisions,
 * open questions, then the key points. Pages published before version 2 have no evidence,
 * reasons or dates; they render with what they have.
 */
export function SummaryView({ summary, markdown }: { summary: PublicSummary | null; markdown: string | null }) {
  if (!summary) {
    if (markdown) return <section className="share-md sum-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />;
    return null;
  }
  const decisions: { text: string; reason?: string | null; status?: "firm" | "tentative"; rejected?: string[]; evidence?: PublicEvidence | null }[] = summary.decisionDetails ?? summary.decisions.map((text) => ({ text }));
  const gaps = coverageNote(summary.coverage);
  return (
    <div className="sum">
      <section className="sum-tldr">
        <h2 className="sum-h">
          TL;DR
          {summary.kind && <span className="sum-kind">{kindLabel(summary.kind)}</span>}
        </h2>
        <p>{summary.tldr}</p>
      </section>
      {summary.actionItems.length > 0 && (
        <section className="sum-section">
          <h2 className="sum-h">Action items</h2>
          <ul className="sum-actions">
            {summary.actionItems.map((a, i) => (
              <li key={i}>
                <span className="sum-box" aria-hidden />
                <span className="sum-item">
                  <span>
                    {a.owner && <b className="sum-owner">{a.owner}</b>}
                    {a.owner && a.committed === false && <span className="sum-flag">{UNCONFIRMED}</span>}
                    {a.task}
                    {a.due && (
                      <span className="sum-due">
                        due {a.due}
                        {a.dueDate ? ` (${a.dueDate})` : ""}
                      </span>
                    )}
                  </span>
                  <Evidence evidence={a.evidence} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {(summary.declined ?? []).length > 0 && (
        <section className="sum-section">
          <h2 className="sum-h">Declined</h2>
          <ul className="sum-list">
            {(summary.declined ?? []).map((d, i) => (
              <li key={i}>
                <span>
                  <b className="sum-owner">{d.by}</b>declined: {d.task}
                </span>
                <Evidence evidence={d.evidence} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {decisions.length > 0 && (
        <section className="sum-section">
          <h2 className="sum-h">Decisions</h2>
          <ul className="sum-list sum-decisions">
            {decisions.map((d, i) => (
              <li key={i}>
                <span>
                  {d.text}
                  {d.status === "tentative" && <span className="sum-flag">tentative</span>}
                </span>
                {d.reason && (
                  <span className="sum-why">
                    <b>Why</b> {d.reason}
                  </span>
                )}
                {(d.rejected ?? []).length > 0 && (
                  <span className="sum-why">
                    <b>Not chosen</b> {(d.rejected ?? []).join("; ")}
                  </span>
                )}
                <Evidence evidence={d.evidence} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <List title="Open questions" items={summary.openQuestions} />
      {summary.topics.length > 0 && (
        <section className="sum-section">
          <h2 className="sum-h">Key points</h2>
          {summary.topics.map((t, i) => (
            <div key={i} className="sum-topic">
              <h3>{t.heading}</h3>
              <ul className="sum-list">
                {t.points.map((p, j) => (
                  <li key={j}>{p}</li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}
      <List title="Next steps" items={summary.nextSteps} />
      {gaps && <p className="sum-gaps">{gaps}</p>}
    </div>
  );
}

function LiveBanner({ live, meta }: { live: LiveState; meta: PublicMeta }) {
  if (meta.status !== "recording") return null;
  if (live.phase === "ended")
    return (
      <section className="share-banner share-banner-done" role="status">
        <div>
          <b>The meeting has ended.</b> The final notes, the summary and the transcript appear here in a few minutes; this page reloads by itself.
        </div>
      </section>
    );
  if (live.phase === "live" && live.data?.status === "finalizing")
    return (
      <section className="share-banner" role="status">
        <span className="share-live-dot" aria-hidden />
        <div>
          <b>The meeting has ended.</b> Writing the final notes and the summary. Below are the notes taken live.
        </div>
      </section>
    );
  if (live.phase === "live") return null;
  return (
    <section className="share-banner" role="status">
      <span className="share-live-dot" aria-hidden />
      <div>
        <b>Recording in progress.</b>{" "}
        {live.phase === "connecting" ? "Connecting to the live notes..." : "The notes, the diagram and the transcript appear here when the meeting ends."}
      </div>
    </section>
  );
}

export function ShareApp({ data }: { data: ShareData }) {
  const dark = useSystemTheme();
  const { meta } = data;
  const recording = meta.status === "recording";
  const live = useLiveMeeting(recording);
  const liveData = recording && live.phase === "live" ? live.data : null;

  // While recording, the live view stands in for the static data.
  const state = (liveData ? liveData.state : data.state) as DocState | null;
  const events = (liveData ? liveData.events : data.events) ?? [];
  const lines = liveData ? liveData.transcript : data.transcript;
  const title = liveData?.title || meta.title;
  const speakers = liveData?.speakers.length ? liveData.speakers : meta.speakers;
  const summary = data.summary ?? null;
  const hasSummary = !!summary || !!data.summaryMd;
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);
  const withDoc = hasDoc(state);
  const [tab, setTab] = useState<Tab>(() => tabFromHash() ?? (hasSummary && !recording ? "summary" : "whiteboard"));

  useEffect(() => {
    document.title = recording ? `${title} (recording)` : title;
  }, [title, recording]);
  useEffect(() => {
    const on = () => {
      const t = tabFromHash();
      if (t) setTab(t);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const choose = (t: Tab) => {
    setTab(t);
    if (window.location.hash !== `#${t}`) window.history.replaceState(null, "", `#${t}`);
  };

  const snap: DocSnapshot | null = useMemo(() => {
    if (!hasDoc(state)) return null;
    const utterances: Utterance[] = lines.map((l, idx) => ({ t: l.t, ts: formatTs(l.t), speaker: l.speaker, text: l.text, idx }));
    return {
      state,
      transcript: utterances,
      events: events as ChangeEvent[],
      createdAt: Date.parse(meta.startedAt),
      title,
      status: liveData ? "running" : "done",
      mode: liveData ? "live" : "headless",
      readOnly: true,
    };
  }, [state, lines, events, meta.startedAt, title, liveData]);
  const clock = liveData ? formatTs(liveData.elapsedSec) : "";

  const whiteboard = snap ? (
    <Doc
      snap={snap}
      fresh={{}}
      now={0}
      dark={dark}
      clock={clock}
      onEdit={async () => "This page is read-only"}
      focus={focus}
      onFocus={(id) => setFocus({ id, n: Date.now() })}
      editable={false}
      extraMeta={<MetaBits meta={meta} />}
      footer={
        <>
          <LiveBanner live={live} meta={meta} />
        </>
      }
    />
  ) : (
    <article className="doc">
      <PageHead meta={meta} title={title} speakers={speakers} />
      {recording ? (
        <LiveBanner live={live} meta={meta} />
      ) : data.doc ? (
        <section className="share-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(data.doc) }} />
      ) : (
        <p className="empty-note">No notes for this meeting{meta.docNote ? `: ${meta.docNote}` : ""}.</p>
      )}
      {!withDoc && !data.doc && !recording && <Transcript lines={lines} open />}
    </article>
  );

  return (
    <div className="share">
      <header className="share-bar">
        <span className="share-brand">Meeting notes</span>
        <nav className="share-tabs" role="tablist" aria-label="Views">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={`share-tab${tab === t.id ? " on" : ""}`} onClick={() => choose(t.id)}>
              {t.label}
              {t.id === "transcript" && lines.length > 0 && <span className="share-tab-count">{lines.length}</span>}
            </button>
          ))}
        </nav>
        <span className="grow" />
        {recording ? (
          <span className="live-pill share-live">
            <span className="share-live-dot" aria-hidden />
            {live.phase === "ended" ? "Ended · publishing" : liveData?.status === "finalizing" ? "Ended · writing notes" : liveData ? `Live · ${shortTs(clock)}` : "Recording"}
          </span>
        ) : (
          <>
            {meta.files.summary && (
              <a className="share-link" href="summary.md" download>
                <FileText size={14} aria-hidden /> Summary (.md)
              </a>
            )}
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
      {tab === "whiteboard" && whiteboard}
      {tab === "summary" && (
        <article className="doc">
          <PageHead meta={meta} title={title} speakers={speakers} />
          {hasSummary ? (
            <SummaryView summary={summary} markdown={data.summaryMd ?? null} />
          ) : recording ? (
            <>
              <LiveBanner live={live} meta={meta} />
              <p className="empty-note">The summary is written when the meeting ends. The Whiteboard tab has the notes so far.</p>
            </>
          ) : (
            <p className="empty-note">No summary for this meeting. The Whiteboard tab has the notes.</p>
          )}
        </article>
      )}
      {tab === "transcript" && (
        <article className="doc">
          <PageHead meta={meta} title={title} speakers={speakers} />
          <LiveBanner live={live} meta={meta} />
          {lines.length ? <TranscriptLines lines={lines} /> : <p className="empty-note">{recording ? "Nothing transcribed yet." : "Nothing was transcribed."}</p>}
        </article>
      )}
    </div>
  );
}
