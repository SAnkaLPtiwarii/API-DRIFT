import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { AskResult, Health, InvestigationResult } from "../types";
import { describeSource, Feedback, Report, ReportTags } from "../components/Report";
import { ErrorBanner, PageHeader } from "../components/ui";

// ---------------------------------------------------------------------------
// Knowledge base + Ask
// ---------------------------------------------------------------------------
export function Knowledge() {
  const [health, setHealth] = useState<Health | null>(null);
  const [chunks, setChunks] = useState<number | null>(null);
  const [content, setContent] = useState("");
  const [source, setSource] = useState("");
  const [service, setService] = useState("");
  const [message, setMessage] = useState("");
  const [indexing, setIndexing] = useState(false);
  const [question, setQuestion] = useState("");
  const [askService, setAskService] = useState("");
  const [answer, setAnswer] = useState<AskResult | null>(null);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState("");

  const loadStats = () =>
    api<{ origins: Array<{ chunks: number }> }>("/api/knowledge/stats")
      .then((d) => setChunks(d.origins.reduce((sum, o) => sum + o.chunks, 0)))
      .catch(() => setChunks(null));

  useEffect(() => {
    api<Health>("/api/health").then(setHealth).catch(() => {});
    void loadStats();
  }, []);

  async function index() {
    setIndexing(true);
    setMessage("");
    try {
      const data = await api<{ id: number }>("/api/knowledge", { json: { content, source, service: service || undefined } });
      setMessage(`Indexed (document ${data.id}). Future diagnoses for this service can cite it.`);
      setContent("");
      void loadStats();
    } catch (err) {
      setMessage(errorMessage(err, "Could not index note."));
    } finally {
      setIndexing(false);
    }
  }

  async function ask() {
    setAsking(true);
    setAskError("");
    setAnswer(null);
    try {
      setAnswer(await api<AskResult>("/api/ask", { json: { question, service: askService || undefined } }));
    } catch (err) {
      setAskError(errorMessage(err, "Could not answer the question."));
    } finally {
      setAsking(false);
    }
  }

  return (
    <>
      <PageHeader title="Knowledge & Ask" subtitle={<>Runbooks, API specs and code the AI uses to explain drift.{chunks !== null && ` ${chunks} chunk(s) indexed.`}</>} />
      {health && (
        <div className="ops-strip" aria-label="Platform status">
          <span><b>AI</b> {health.llm.available ? "available" : `paused (${health.llm.reason})`}</span>
          <span><b>Model</b> {health.llm.models.chat}</span>
          <span><b>Retrieval</b> {health.retrieval.mode}{health.retrieval.rerank === "llm" ? " + re-rank" : ""}</span>
          <span><b>Queue</b> {health.queue.mode}{typeof health.queue.waiting === "number" ? ` · ${health.queue.waiting} waiting` : ""}</span>
          <span><b>Tokens today</b> {health.llm.tokensToday.toLocaleString()}</span>
        </div>
      )}

      <section className="panel">
        <div className="section-heading"><h2>Ask the knowledge base</h2></div>
        <label>Question<textarea value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Which controller handles flight search, and what does it call?" /></label>
        <label className="narrow">Service filter <span className="muted">optional</span><input value={askService} onChange={(e) => setAskService(e.target.value)} /></label>
        <div className="actions"><button onClick={ask} disabled={asking || question.trim().length < 3}>{asking ? "Thinking…" : "Ask"}</button></div>
        <ErrorBanner message={askError} />
        {answer && (
          <>
            <div className="tag-row answer-tags">
              {answer.cached ? <span className="tag purple">From semantic cache (#{answer.cached.fromId})</span> : <span className="tag">Fresh answer</span>}
              <span className="tag">{answer.latencyMs} ms</span>
            </div>
            <div className="summary-card answer"><div className="eyebrow">ANSWER</div><p>{answer.answer}</p></div>
            <Feedback targetType="ask" targetId={answer.id} />
            <div className="result-columns">
              <div><h3>Cited</h3>{answer.citations.length ? <ul>{answer.citations.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p className="muted">No citations returned.</p>}</div>
              <div><h3>Retrieved</h3><ul>{answer.retrievedSources.map((s, i) => <li key={i}>{describeSource(s)}</li>)}</ul></div>
            </div>
          </>
        )}
      </section>

      <section className="panel">
        <div className="section-heading"><h2>Add a runbook or incident note</h2></div>
        <p className="muted">For bulk import of docs, Swagger specs and route maps, run <code>npm run ingest</code> in the backend.</p>
        <div className="field-grid">
          <label>Source label<input value={source} onChange={(e) => setSource(e.target.value)} placeholder="voucher-service incident runbook" /></label>
          <label>Service <span className="muted">must match the monitor's service</span><input value={service} onChange={(e) => setService(e.target.value)} /></label>
        </div>
        <label>Text<textarea className="knowledge" value={content} onChange={(e) => setContent(e.target.value)} placeholder="Incident: UAT returned status=null after deploy… Resolution: …" /></label>
        <div className="actions"><button className="secondary" onClick={index} disabled={indexing || content.length < 20 || !source}>{indexing ? "Indexing…" : "Index note"}</button></div>
        {message && <div className={message.startsWith("Indexed") ? "success-banner" : "error-banner"}>{message}</div>}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Manual compare (optional; monitors do this automatically)
// ---------------------------------------------------------------------------
export function ManualCompare() {
  const [endpoint, setEndpoint] = useState("/vouchers");
  const [service, setService] = useState("voucher-service");
  const [baselineEnvironment, setBaselineEnvironment] = useState("dev");
  const [currentEnvironment, setCurrentEnvironment] = useState("uat");
  const [baseline, setBaseline] = useState(JSON.stringify({ voucher: { id: 123, status: "ACTIVE" } }, null, 2));
  const [current, setCurrent] = useState(JSON.stringify({ voucher: { id: "123", status: null } }, null, 2));
  const [errorLogs, setErrorLogs] = useState("");
  const [result, setResult] = useState<InvestigationResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function investigate() {
    setLoading(true);
    setError("");
    setResult(null);
    try {
      let baselineJson: unknown;
      let currentJson: unknown;
      try {
        baselineJson = JSON.parse(baseline);
        currentJson = JSON.parse(current);
      } catch {
        throw new Error("Both response editors must contain valid JSON.");
      }
      setResult(await api<InvestigationResult>("/api/investigations", {
        json: {
          endpoint,
          service,
          baselineEnvironment,
          currentEnvironment,
          baseline: baselineJson,
          current: currentJson,
          errorLogs: errorLogs.split("\n").map((l) => l.trim()).filter(Boolean)
        }
      }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <PageHeader title="Manual compare" subtitle="One-off check for two responses you already have. For ongoing checks, create a monitor instead: it calls the APIs for you." />
      <section className="panel">
        <div className="field-grid four">
          <label>Endpoint<input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} /></label>
          <label>Service<input value={service} onChange={(e) => setService(e.target.value)} /></label>
          <label>Baseline env<input value={baselineEnvironment} onChange={(e) => setBaselineEnvironment(e.target.value)} /></label>
          <label>Current env<input value={currentEnvironment} onChange={(e) => setCurrentEnvironment(e.target.value)} /></label>
        </div>
        <div className="json-grid">
          <label>Baseline response (JSON)<textarea className="code" spellCheck={false} value={baseline} onChange={(e) => setBaseline(e.target.value)} /></label>
          <label>Current response (JSON)<textarea className="code" spellCheck={false} value={current} onChange={(e) => setCurrent(e.target.value)} /></label>
        </div>
        <label>Error logs <span className="muted">optional, one per line</span><textarea className="logs" value={errorLogs} onChange={(e) => setErrorLogs(e.target.value)} /></label>
        <div className="actions"><button onClick={investigate} disabled={loading}>{loading ? "Investigating…" : "Compare"}</button></div>
        <ErrorBanner message={error} />
      </section>
      {result && (
        <section className="panel">
          <div className="section-heading"><h2>Result</h2><ReportTags result={result} /></div>
          <Report result={result} />
        </section>
      )}
    </>
  );
}
