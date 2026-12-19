import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { InvestigationResult, SourceRef } from "../types";

export function describeSource(source: SourceRef): string {
  const parts = [
    typeof source.similarity === "number" ? `vector ${source.similarity.toFixed(3)}` : "",
    typeof source.keywordRank === "number" ? `keyword ${source.keywordRank.toFixed(3)}` : "",
    source.reranked ? "re-ranked" : ""
  ].filter(Boolean);
  return parts.length ? `${source.source} · ${parts.join(" · ")}` : source.source;
}

export function Feedback({ targetType, targetId }: { targetType: "ask" | "investigation"; targetId: number }) {
  const [sent, setSent] = useState<1 | -1 | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setSent(null);
    setError("");
  }, [targetType, targetId]);

  async function send(rating: 1 | -1) {
    setError("");
    try {
      await api("/api/feedback", { json: { targetType, targetId, rating } });
      setSent(rating);
    } catch (err) {
      setError(errorMessage(err, "Could not send feedback."));
    }
  }

  return (
    <div className="feedback">
      <span className="muted">Was this helpful?</span>
      <button className={`secondary small ${sent === 1 ? "chosen" : ""}`} disabled={sent !== null} onClick={() => send(1)} aria-label="Helpful">👍</button>
      <button className={`secondary small ${sent === -1 ? "chosen" : ""}`} disabled={sent !== null} onClick={() => send(-1)} aria-label="Not helpful">👎</button>
      {sent !== null && <span className="muted">Thanks, recorded{sent === -1 ? " (this answer won't be reused from cache)" : ""}.</span>}
      {error && <span className="muted">{error}</span>}
    </div>
  );
}

export function ReportTags({ result }: { result: InvestigationResult }) {
  return (
    <div className="tag-row">
      <span className={`tag ${result.diagnosis.mode === "llm" ? "purple" : ""}`}>{result.diagnosis.mode === "llm" ? "LLM diagnosis" : "Rule-based mode"}</span>
      <span className="tag">{result.metadata.ragEnabled ? "RAG context used" : "No RAG context"}</span>
    </div>
  );
}

const show = (value: unknown) => (value === undefined ? "—" : JSON.stringify(value));

export function Report({ result }: { result: InvestigationResult }) {
  return (
    <>
      <div className="summary-card"><div className="eyebrow">AI SUMMARY{result.diagnosis.model ? ` · ${result.diagnosis.model}` : ""}</div><p>{result.diagnosis.summary}</p></div>
      {result.id !== null && <Feedback targetType="investigation" targetId={result.id} />}
      <h3>What changed <span className="count">{result.drift.length}</span></h3>
      {result.drift.length === 0 ? <p className="muted">No differences found.</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Field</th><th>Change</th><th>{result.baselineEnvironment}</th><th>{result.currentEnvironment}</th><th>Severity</th></tr></thead>
          <tbody>{result.drift.map((item, index) => (
            <tr key={`${item.path}-${index}`}>
              <td className="path">{item.path}</td><td>{item.type.replace("_", " ")}</td>
              <td><code>{show(item.baseline)}</code></td>
              <td><code>{show(item.current)}</code></td>
              <td><span className={`severity ${item.severity}`}>{item.severity}</span></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <h3>Likely causes</h3>
      {result.diagnosis.likelyCauses.length === 0 ? <p className="muted">No likely causes could be inferred from the evidence.</p> : result.diagnosis.likelyCauses.map((cause, index) => (
        <article className="cause-card" key={index}>
          <div className="cause-top"><strong>{cause.cause}</strong><span className={`severity ${cause.confidence}`}>{cause.confidence} confidence</span></div>
          <ul>{cause.evidence.map((item, i) => <li key={i}>{item}</li>)}</ul>
        </article>
      ))}
      <div className="result-columns">
        <div><h3>Suggested tests</h3>{result.diagnosis.suggestedTests.length ? <ul>{result.diagnosis.suggestedTests.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p className="muted">None.</p>}</div>
        <div><h3>Unknowns</h3>{result.diagnosis.unknowns.length ? <ul>{result.diagnosis.unknowns.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p className="muted">None.</p>}</div>
      </div>
      <h3>Retrieved sources</h3>
      {result.retrievedSources.length ? <ul>{result.retrievedSources.map((source, i) => <li key={i}>{describeSource(source)}</li>)}</ul> : <p className="muted">No knowledge chunks were retrieved. Index runbooks on the Knowledge page to improve diagnoses.</p>}
    </>
  );
}
