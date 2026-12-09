"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Eye, EyeOff, Plus, RefreshCw, Trash2, X } from "lucide-react";
import type { ChatLocalCheckResult, ChatSettingsPatch, ChatSettingsView, ChatTargetId, ChatToolSettingsView } from "@/lib/chat/types";
import { ICON_BUTTON, TargetLogo } from "./agentVisual";

const API = "/api/chat/settings";

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)]";
const BUTTON = `inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-md border px-3 text-[12px] font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 disabled:opacity-40 ${FOCUS}`;
// 입력 글자는 16px — 작은 화면에서 눌렀을 때 화면이 확대되지 않게.
const FIELD = `min-h-11 w-full min-w-0 rounded-md border bg-transparent px-2 text-[16px] transition-colors duration-150 hover:border-[var(--chat-text-muted)] disabled:opacity-40 ${FOCUS}`;
const LABEL = "text-[11px] font-semibold";
const BORDER = { borderColor: "var(--chat-border)" } as const;
const MUTED = { color: "var(--chat-text-muted)" } as const;
const SECONDARY = { color: "var(--chat-text-secondary)" } as const;

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch { /* 본문 없음 */ }
  return `요청에 실패했습니다 (${response.status})`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as T;
}

/** 저장하고 새 설정을 돌려준다. 실패하면 null(이유는 화면 위쪽에 나온다). */
type SaveSettings = (patch: ChatSettingsPatch) => Promise<ChatSettingsView | null>;

function statusOf(tool: ChatToolSettingsView): string {
  if (!tool.available) return tool.reason ?? "쓸 수 없음";
  return tool.enabled ? "사용 중" : "꺼 둠";
}

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`group inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md transition-opacity duration-150 active:opacity-70 disabled:opacity-40 ${FOCUS}`}
    >
      <span
        aria-hidden="true"
        className="relative block h-6 w-10 rounded-full transition-colors duration-150 group-hover:opacity-80"
        style={{ background: on ? "var(--chat-accent)" : "var(--chat-border)" }}
      >
        <span
          className="absolute top-1 block h-4 w-4 rounded-full transition-[left] duration-150"
          style={{ left: on ? 20 : 4, background: "var(--chat-text)" }}
        />
      </span>
    </button>
  );
}

function ToolCard({
  tool,
  view,
  busy,
  onSave,
}: {
  tool: ChatToolSettingsView;
  view: ChatSettingsView;
  busy: boolean;
  onSave: SaveSettings;
}) {
  const [newModel, setNewModel] = useState("");
  const saveTool = (patch: NonNullable<ChatSettingsPatch["tools"]>[ChatTargetId]) => onSave({ tools: { [tool.id]: patch } });
  const visible = tool.models.filter((model) => !model.hidden);
  const baseModel = visible.find((model) => model.id === (tool.defaultModel ?? tool.toolDefaultModel));
  const efforts = baseModel ? baseModel.efforts ?? [] : [...new Set(visible.flatMap((model) => model.efforts ?? []))];
  const effortOptions = tool.defaultEffort && !efforts.includes(tool.defaultEffort) ? [...efforts, tool.defaultEffort] : efforts;
  const added = tool.models.filter((model) => model.source === "added").map((model) => model.id);
  const hidden = tool.models.filter((model) => model.hidden).map((model) => model.id);
  const fieldId = (name: string) => `settings-${tool.id}-${name}`;

  const addModel = async (event: FormEvent) => {
    event.preventDefault();
    const id = newModel.trim();
    if (!id) return;
    if (tool.models.some((model) => model.id === id)) {
      // 숨겨 둔 모델을 다시 넣으면 보이게 한다.
      if (hidden.includes(id) && (await saveTool({ hiddenModels: hidden.filter((item) => item !== id) }))) setNewModel("");
      return;
    }
    if (await saveTool({ addedModels: [...added, id] })) setNewModel("");
  };

  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 sm:p-4" style={{ ...BORDER, background: "var(--chat-surface)" }} aria-label={`${tool.label} 설정`} data-tool={tool.id}>
      <div className="flex min-w-0 items-center gap-2">
        <TargetLogo target={tool.id} size={20} className={tool.enabled && tool.available ? "" : "opacity-60 grayscale"} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h3 className="min-w-0 truncate text-sm font-semibold">{tool.label}</h3>
          <p className="min-w-0 break-words text-[11px]" style={tool.available ? SECONDARY : { color: "var(--chat-warn)" }} data-role="tool-status">{statusOf(tool)}</p>
        </div>
        <span className={LABEL} style={SECONDARY} aria-hidden="true">사용</span>
        <Switch on={tool.enabled} label={`${tool.label} 사용`} disabled={busy} onChange={(next) => void saveTool({ enabled: next })} />
      </div>

      {tool.id === "local" && <LocalServer view={view} busy={busy} onSave={onSave} />}

      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("model")}>
          <span className={LABEL}>기본 모델</span>
          <select
            id={fieldId("model")}
            className={FIELD}
            style={BORDER}
            value={tool.defaultModel ?? ""}
            disabled={busy}
            onChange={(event) => void saveTool({ defaultModel: event.target.value || null })}
          >
            <option value="">{tool.id === "local" ? "정하지 않음 (목록의 첫 모델)" : "정하지 않음 (도구가 정함)"}</option>
            {visible.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
        </label>
        {effortOptions.length > 0 && (
          <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("effort")}>
            <span className={LABEL}>기본 생각 수준</span>
            <select
              id={fieldId("effort")}
              className={FIELD}
              style={BORDER}
              value={tool.defaultEffort ?? ""}
              disabled={busy}
              onChange={(event) => void saveTool({ defaultEffort: event.target.value || null })}
            >
              <option value="">정하지 않음 (도구가 정함)</option>
              {effortOptions.map((effort) => <option key={effort} value={effort}>{efforts.includes(effort) ? effort : `${effort} (기본 모델에서는 쓰지 않음)`}</option>)}
            </select>
          </label>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className={LABEL}>고르는 곳에 보일 모델</span>
        {tool.models.length === 0 && <p className="text-[11px]" style={MUTED}>{tool.modelsNote ?? "읽은 모델이 없습니다. 모델 ID 를 직접 넣을 수 있습니다."}</p>}
        {tool.models.length > 0 && tool.modelsNote && <p className="text-[11px]" style={MUTED}>{tool.modelsNote}</p>}
        <ul className="flex min-w-0 flex-col">
          {tool.models.map((model) => {
            const isDefault = model.id === tool.defaultModel;
            return (
              <li key={model.id} className="flex min-w-0 items-center gap-2 border-b last:border-b-0" style={BORDER} data-model={model.id}>
                <span className={`min-w-0 flex-1 break-all py-1 text-[12px] ${model.hidden ? "line-through" : ""}`} style={model.hidden ? MUTED : undefined}>
                  {model.label}
                  {model.label !== model.id && <span className="ml-1 text-[11px]" style={MUTED}>{model.id}</span>}
                </span>
                {model.source === "added" && <span className="shrink-0 text-[11px]" style={MUTED}>직접 넣음</span>}
                {isDefault && <span className="shrink-0 text-[11px]" style={SECONDARY}>기본</span>}
                {model.source === "added" ? (
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    style={SECONDARY}
                    disabled={busy || isDefault}
                    aria-label={`${model.id} 삭제`}
                    title={isDefault ? "기본 모델은 지울 수 없습니다" : "삭제"}
                    onClick={() => void saveTool({ addedModels: added.filter((id) => id !== model.id) })}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    style={SECONDARY}
                    disabled={busy || isDefault}
                    aria-pressed={!model.hidden}
                    aria-label={`${model.label} 보이기`}
                    title={isDefault ? "기본 모델은 숨길 수 없습니다" : model.hidden ? "숨김 — 눌러서 보이기" : "보임 — 눌러서 숨기기"}
                    onClick={() => void saveTool({ hiddenModels: model.hidden ? hidden.filter((id) => id !== model.id) : [...hidden, model.id] })}
                  >
                    {model.hidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <form className="flex min-w-0 items-end gap-2 pt-1" onSubmit={(event) => void addModel(event)}>
          <label className="flex min-w-0 flex-1 flex-col gap-1" htmlFor={fieldId("add")}>
            <span className="sr-only">{tool.label} 모델 ID 추가</span>
            <input
              id={fieldId("add")}
              className={FIELD}
              style={BORDER}
              value={newModel}
              onChange={(event) => setNewModel(event.target.value)}
              placeholder="모델 ID"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={200}
            />
          </label>
          <button type="submit" className={BUTTON} style={BORDER} disabled={busy || !newModel.trim()}>
            <Plus size={14} aria-hidden="true" />
            추가
          </button>
        </form>
      </div>
    </section>
  );
}

function LocalServer({ view, busy, onSave }: { view: ChatSettingsView; busy: boolean; onSave: SaveSettings }) {
  const saved = view.local.baseUrl ?? "";
  const [url, setUrl] = useState(saved);
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ChatLocalCheckResult | null>(null);
  const dirty = url.trim() !== saved || key !== "";

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setResult(null);
    const next = url.trim();
    const stored = await onSave({ local: { ...(next !== saved ? { baseUrl: next || null } : {}), ...(key ? { apiKey: key } : {}) } });
    if (!stored) return;
    setKey("");
    // 서버가 다듬은 주소(끝의 / 등)로 맞춘다.
    setUrl(stored.local.baseUrl ?? "");
  };

  const check = async () => {
    setChecking(true);
    setResult(null);
    try {
      const data = await request<{ result: ChatLocalCheckResult }>(`${API}/check`, { method: "POST" });
      setResult(data.result);
    } catch (error) {
      setResult({ ok: false, error: error instanceof Error ? error.message : "확인하지 못했습니다" });
    } finally {
      setChecking(false);
    }
  };

  const keyState = view.local.apiKeySaved ? "저장됨" : view.local.apiKeyFromEnv ? "환경변수의 키를 씀" : "없음";
  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={(event) => void save(event)} aria-label="Local 서버">
      <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-local-url">
        <span className={LABEL}>서버 주소</span>
        <input
          id="settings-local-url"
          type="url"
          inputMode="url"
          className={FIELD}
          style={BORDER}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="http://localhost:11434/v1"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={500}
        />
        {view.local.baseUrlSource === "env" && <span className="text-[11px]" style={MUTED}>환경변수 MMC_OPENAI_BASE_URL 의 값입니다. 여기서 저장하면 저장한 값을 씁니다.</span>}
      </label>
      <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-local-key">
        <span className={LABEL}>API 키 <span className="font-normal" style={SECONDARY} data-role="key-state">({keyState})</span></span>
        <input
          id="settings-local-key"
          type="password"
          className={FIELD}
          style={BORDER}
          value={key}
          onChange={(event) => setKey(event.target.value)}
          placeholder={view.local.apiKeySaved ? "바꾸려면 새 키를 넣습니다" : "서버가 요구할 때만"}
          autoComplete="off"
          maxLength={500}
        />
        <span className="text-[11px]" style={MUTED}>저장한 키는 다시 보여 주지 않습니다. 서버 주소를 바꾸면 저장한 키는 지워집니다.</span>
      </label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button type="submit" className={BUTTON} style={{ ...BORDER, ...(dirty ? { color: "var(--chat-accent)" } : {}) }} disabled={busy || !dirty}>저장</button>
        <button type="button" className={BUTTON} style={BORDER} disabled={busy || checking || dirty || !saved} onClick={() => void check()} title={dirty ? "먼저 저장합니다" : undefined}>
          {checking ? "확인 중…" : "연결 확인"}
        </button>
        {view.local.apiKeySaved && (
          <button type="button" className={BUTTON} style={BORDER} disabled={busy} onClick={() => void onSave({ local: { clearApiKey: true } })}>키 지우기</button>
        )}
      </div>
      {result && (
        <p role="status" className="min-w-0 break-words text-[12px]" style={{ color: result.ok ? "var(--chat-ok)" : "var(--chat-warn)" }} data-role="check-result">
          {result.ok
            ? `연결됨 — 모델 ${result.modelCount}개${result.models.length ? `: ${result.models.slice(0, 5).join(", ")}${result.modelCount > 5 ? " …" : ""}` : ""}`
            : `연결하지 못했습니다: ${result.error}`}
        </p>
      )}
    </form>
  );
}

/** 설정 화면. 바꾸면 바로 저장하고(글 입력은 저장·추가 버튼), 저장한 값은 다음에 보내는 글부터 쓰인다. */
export function SettingsPanel({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [view, setView] = useState<ChatSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const data = await request<{ settings: ChatSettingsView }>(API);
      setView(data.settings);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "설정을 불러오지 못했습니다.");
    }
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  const save = useCallback<SaveSettings>(async (patch) => {
    setBusy(true);
    try {
      const data = await request<{ settings: ChatSettingsView }>(API, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      setView(data.settings);
      setError(null);
      onChanged();
      return data.settings;
    } catch (err) {
      setError(err instanceof Error ? err.message : "저장하지 못했습니다.");
      return null;
    } finally {
      setBusy(false);
    }
  }, [onChanged]);

  const toggleDefault = (id: ChatTargetId) => {
    if (!view) return;
    const next = view.defaultTargets.includes(id) ? view.defaultTargets.filter((item) => item !== id) : [...view.defaultTargets, id];
    void save({ defaultTargets: next });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex min-w-0 flex-col pt-[env(safe-area-inset-top)]"
      role="dialog"
      aria-modal="true"
      aria-label="설정"
      style={{ background: "var(--chat-bg)", color: "var(--chat-text)" }}
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
    >
      <header className="flex min-h-12 min-w-0 shrink-0 items-center gap-2 border-b px-3 sm:min-h-14 sm:px-4" style={{ ...BORDER, background: "var(--chat-surface)" }}>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">설정</h2>
        <button type="button" className={ICON_BUTTON} style={SECONDARY} onClick={() => void load()} aria-label="설정 다시 읽기" title="다시 읽기">
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        <button ref={closeRef} type="button" className={ICON_BUTTON} style={SECONDARY} onClick={onClose} aria-label="설정 닫기" title="닫기">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-4 pb-[calc(env(safe-area-inset-bottom)+16px)] md:px-5">
        <div className="mx-auto flex w-full min-w-0 max-w-[720px] flex-col gap-4">
          {error && <p role="alert" className="min-w-0 break-words rounded-md border px-3 py-2 text-[12px]" style={{ borderColor: "var(--chat-warn)", color: "var(--chat-warn)" }}>{error}</p>}
          {!view && !error && <p role="status" className="text-xs" style={SECONDARY}>설정을 불러오는 중…</p>}
          {view && (
            <>
              <p className="text-[11px]" style={MUTED}>바꾼 값은 다음에 보내는 글부터 쓰입니다. 답하는 중인 실행은 그대로 끝납니다.</p>
              <section className="flex min-w-0 flex-col gap-2 rounded-lg border p-3 sm:p-4" style={{ ...BORDER, background: "var(--chat-surface)" }} aria-label="새 대화에서 처음 고를 도구">
                <h3 className="text-sm font-semibold">새 대화에서 처음 고를 도구</h3>
                <div className="flex min-w-0 flex-wrap gap-2">
                  {view.tools.map((tool) => {
                    const on = view.defaultTargets.includes(tool.id);
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        aria-pressed={on}
                        disabled={busy || !tool.enabled}
                        onClick={() => toggleDefault(tool.id)}
                        title={tool.enabled ? undefined : "꺼 둔 도구입니다"}
                        className={BUTTON}
                        style={on ? { borderColor: "var(--chat-accent)", background: "var(--chat-accent-soft)" } : BORDER}
                      >
                        <TargetLogo target={tool.id} size={14} className={tool.enabled ? "" : "opacity-60 grayscale"} />
                        {tool.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px]" style={MUTED}>하나도 고르지 않으면 마지막으로 골랐던 도구가 골라져 있습니다.</p>
              </section>
              {view.tools.map((tool) => <ToolCard key={tool.id} tool={tool} view={view} busy={busy} onSave={save} />)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
