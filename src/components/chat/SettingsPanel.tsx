"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, ChevronDown, Eye, EyeOff, Languages, Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { LANGS, LANG_NAMES, isLang, t, type Lang } from "@/lib/chat/i18n";
import {
  MODEL_SEARCH_OVER,
  SERVICE_LIMITS,
  SERVICE_PRESET_GROUPS,
  SERVICE_PRESETS,
  matchesModelQuery,
  type ChatServiceCheckResult,
  type ChatServiceSettingsPatch,
  type ChatServiceSettingsView,
  type ChatSettingsModel,
  type ChatSettingsPatch,
  type ChatSettingsView,
  type ChatTargetId,
  type ChatToolSettingsPatch,
  type ChatToolSettingsView,
} from "@/lib/chat/types";
import { contextSourceText, contextText, effortRangeText, parseContextInput } from "@/lib/chat/modelMeta";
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

interface SaveResult {
  settings: ChatSettingsView;
  createdServiceId?: string;
}

/** 저장하고 새 설정을 돌려준다. 실패하면 null(이유는 화면 위쪽에 나온다). */
type SaveSettings = (patch: ChatSettingsPatch) => Promise<SaveResult | null>;

function statusOf(item: { available: boolean; reason?: string; enabled: boolean }): string {
  if (!item.available) return item.reason ?? "쓸 수 없음";
  return item.enabled ? "사용 중" : "꺼 둠";
}

/** 서비스 id 를 입력칸 id 로 쓸 수 있게 바꾼다("svc:1ab" → "svc-1ab"). */
function domId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "-");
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

type ModelPatch = { addedModels?: string[]; hiddenModels?: string[]; modelMode?: "all" | "picked"; shownModels?: string[]; modelContext?: Record<string, number | null> };

/** 모델 이름 아래 한 줄: context length(직접 넣은 값은 "직접 입력")와 받는 생각 수준의 범위. 둘 다 없으면 그리지 않는다. */
function ModelMetaLine({ model }: { model: ChatSettingsModel }) {
  const context = contextText(model.context, { markManual: true });
  const efforts = effortRangeText(model.efforts);
  if (!context && !efforts) return null;
  return (
    <span className="block text-[11px] leading-4" style={SECONDARY} data-role="model-meta">
      {context && <span title={model.context ? contextSourceText(model.context) : undefined} data-context-source={model.context?.source}>{context}</span>}
      {context && efforts && " · "}
      {efforts && <span title="받는 생각 수준">{efforts}</span>}
    </span>
  );
}

/** context length 를 직접 넣는 칸(모델 한 줄 안에서 이름 자리를 대신한다). 비우고 저장하면 직접 넣은 값을 지운다. */
function ContextEditor({ model, busy, onSave, onClose }: { model: ChatSettingsModel; busy: boolean; onSave: (value: number | null) => Promise<unknown>; onClose: () => void }) {
  const [text, setText] = useState(model.context?.source === "manual" ? String(model.context.tokens) : "");
  const [bad, setBad] = useState(false);
  const name = `${model.label} context length`;
  const errorId = `ctx-error-${domId(model.id)}`;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = text.trim();
    const value = trimmed ? parseContextInput(trimmed) : null;
    if (trimmed && value === null) {
      setBad(true);
      return;
    }
    if (await onSave(value)) onClose();
  };
  return (
    <form className="flex min-w-0 flex-1 items-center gap-1 py-1" onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {/* 칸 위의 한 줄: 평소에는 칸의 이름, 잘못 적었으면 그 자리에 이유(칸 아래에 줄을 더하지 않는다 — 버튼이 칸과 나란히 남는다). */}
        {bad ? (
          <span id={errorId} className="text-[11px]" style={{ color: "var(--chat-warn)" }}>토큰 수를 숫자로 적어 주십시오 (200000, 200K, 1M).</span>
        ) : (
          <span className="truncate text-[11px]" style={SECONDARY} aria-hidden="true">{name}</span>
        )}
        <input
          autoFocus
          className={FIELD}
          style={bad ? { borderColor: "var(--chat-warn)" } : BORDER}
          value={text}
          onChange={(event) => { setText(event.target.value); setBad(false); }}
          placeholder="토큰 수 (예: 200K, 1M)"
          inputMode="text"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={20}
          aria-label={name}
          aria-invalid={bad}
          aria-describedby={bad ? errorId : undefined}
        />
      </div>
      <button type="submit" className={`${ICON_BUTTON} self-end`} style={SECONDARY} disabled={busy} aria-label={`${model.label} context length 저장`} title="저장">
        <Check size={14} aria-hidden="true" />
      </button>
      <button type="button" className={`${ICON_BUTTON} self-end`} style={SECONDARY} aria-label="취소" title="취소" onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
    </form>
  );
}

/**
 * 고르는 곳에 보일 모델 목록: 숨기기·직접 넣은 모델 지우기·모델 ID 추가. 도구와 서비스가 함께 쓴다.
 * pick 은 서비스만: on 이면 서버가 알려 준 모델은 고른 것만 보인다(모델이 아주 많은 서비스).
 */
function ModelList({
  owner,
  fieldId,
  models,
  defaultModel,
  modelsNote,
  busy,
  pick,
  onSave,
}: {
  owner: string;
  fieldId: string;
  models: ChatSettingsModel[];
  defaultModel: string | undefined;
  modelsNote: string | undefined;
  busy: boolean;
  pick?: { on: boolean; listDefault?: string };
  onSave: (patch: ModelPatch) => Promise<unknown>;
}) {
  const [newModel, setNewModel] = useState("");
  const [query, setQuery] = useState("");
  const [editingContext, setEditingContext] = useState<string | null>(null);
  const added = models.filter((model) => model.source === "added").map((model) => model.id);
  const hidden = models.filter((model) => model.hidden).map((model) => model.id);
  const listed = models.filter((model) => model.source === "tool");
  const shown = listed.filter((model) => !model.hidden).map((model) => model.id);
  const searchable = models.length > MODEL_SEARCH_OVER;
  const matched = searchable ? models.filter((model) => matchesModelQuery(model, query)) : models;
  // 고른 것만 보이는 방식에서는 기본 모델(정하지 않았으면 서버 목록의 첫 모델)을 숨길 수 없다.
  const fixedId = defaultModel ?? (pick?.on ? pick.listDefault : undefined);
  const setHidden = (id: string, hide: boolean): ModelPatch =>
    pick?.on
      ? { shownModels: hide ? shown.filter((item) => item !== id) : [...shown, id] }
      : { hiddenModels: hide ? [...hidden, id] : hidden.filter((item) => item !== id) };

  const addModel = async (event: FormEvent) => {
    event.preventDefault();
    const id = newModel.trim();
    if (!id) return;
    if (models.some((model) => model.id === id)) {
      // 숨겨 둔 모델을 다시 넣으면 보이게 한다.
      if (hidden.includes(id) && (await onSave(setHidden(id, false)))) setNewModel("");
      return;
    }
    if (await onSave({ addedModels: [...added, id] })) setNewModel("");
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className={LABEL}>고르는 곳에 보일 모델</span>
      {models.length === 0 && <p className="break-words text-[11px]" style={MUTED}>{modelsNote ?? "읽은 모델이 없습니다. 모델 ID 를 직접 넣을 수 있습니다."}</p>}
      {models.length > 0 && modelsNote && <p className="break-words text-[11px]" style={MUTED}>{modelsNote}</p>}
      {searchable && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <label className="relative flex min-w-0 flex-1 basis-40 items-center" htmlFor={`${fieldId}-search`}>
            <span className="sr-only">{owner} 모델 찾기</span>
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2" style={MUTED} />
            <input
              id={`${fieldId}-search`}
              type="search"
              className={`${FIELD} pl-8`}
              style={BORDER}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="모델 찾기"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={200}
            />
          </label>
          <span className="shrink-0 text-[11px]" style={SECONDARY} data-role="model-count">보임 {models.length - hidden.length} / 전체 {models.length}</span>
          {pick && listed.length > 0 && (
            <>
              <button type="button" className={BUTTON} style={BORDER} disabled={busy || (pick.on && shown.every((id) => id === fixedId))} onClick={() => void onSave({ modelMode: "picked", shownModels: [] })}>모두 숨기기</button>
              <button type="button" className={BUTTON} style={BORDER} disabled={busy || (!pick.on && hidden.length === 0)} onClick={() => void onSave({ modelMode: "all", hiddenModels: [] })}>모두 보이기</button>
            </>
          )}
        </div>
      )}
      {searchable && matched.length === 0 && <p className="text-[11px]" style={MUTED}>맞는 모델이 없습니다.</p>}
      <ul className="flex max-h-80 min-w-0 flex-col overflow-y-auto">
        {matched.map((model) => {
          const isDefault = model.id === fixedId;
          if (editingContext === model.id) {
            return (
              <li key={model.id} className="flex min-w-0 items-center gap-2 border-b last:border-b-0" style={BORDER} data-model={model.id}>
                <ContextEditor model={model} busy={busy} onSave={(value) => onSave({ modelContext: { [model.id]: value } })} onClose={() => setEditingContext(null)} />
              </li>
            );
          }
          return (
            <li key={model.id} className="flex min-w-0 items-center gap-2 border-b last:border-b-0" style={BORDER} data-model={model.id}>
              <span className="min-w-0 flex-1 py-1">
                <span className={`block break-all text-[12px] ${model.hidden ? "line-through" : ""}`} style={model.hidden ? MUTED : undefined}>
                  {model.label}
                  {model.label !== model.id && <span className="ml-1 text-[11px]" style={MUTED}>{model.id}</span>}
                </span>
                <ModelMetaLine model={model} />
              </span>
              {model.source === "added" && <span className="shrink-0 text-[11px]" style={MUTED}>직접 넣음</span>}
              {isDefault && <span className="shrink-0 text-[11px]" style={SECONDARY}>기본</span>}
              <button
                type="button"
                className={ICON_BUTTON}
                style={SECONDARY}
                disabled={busy}
                aria-label={`${model.label} context length 직접 입력`}
                title="context length 직접 입력"
                onClick={() => setEditingContext(model.id)}
              >
                <Pencil size={14} aria-hidden="true" />
              </button>
              {model.source === "added" ? (
                <button
                  type="button"
                  className={ICON_BUTTON}
                  style={SECONDARY}
                  disabled={busy || isDefault}
                  aria-label={`${model.id} 삭제`}
                  title={isDefault ? "기본 모델은 지울 수 없습니다" : "삭제"}
                  onClick={() => void onSave({ addedModels: added.filter((id) => id !== model.id) })}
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
                  onClick={() => void onSave(setHidden(model.id, !model.hidden))}
                >
                  {model.hidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <form className="flex min-w-0 items-end gap-2 pt-1" onSubmit={(event) => void addModel(event)}>
        <label className="flex min-w-0 flex-1 flex-col gap-1" htmlFor={fieldId}>
          <span className="sr-only">{owner} 모델 ID 추가</span>
          <input
            id={fieldId}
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
  );
}

/** 기본 모델 고르기의 한 줄: 모델 이름 뒤에 context length(알 때만). */
function optionText(model: ChatSettingsModel): string {
  const context = contextText(model.context);
  return context ? `${model.label} · ${context}` : model.label;
}

function ToolCard({ tool, busy, onSave }: { tool: ChatToolSettingsView; busy: boolean; onSave: SaveSettings }) {
  const saveTool = (patch: ChatToolSettingsPatch) => onSave({ tools: { [tool.id]: patch } });
  const visible = tool.models.filter((model) => !model.hidden);
  const baseModel = visible.find((model) => model.id === (tool.defaultModel ?? tool.toolDefaultModel));
  const efforts = baseModel ? baseModel.efforts ?? [] : [...new Set(visible.flatMap((model) => model.efforts ?? []))];
  const effortOptions = tool.defaultEffort && !efforts.includes(tool.defaultEffort) ? [...efforts, tool.defaultEffort] : efforts;
  const fieldId = (name: string) => `settings-${tool.id}-${name}`;
  // 도구가 정하는 기본 모델: 이름을 알면 이름, context length 를 알면 그 값.
  const toolDefaultLabel = tool.models.find((model) => model.id === tool.toolDefaultModel)?.label ?? tool.toolDefaultModel;
  const toolDefaultMeta = [toolDefaultLabel, contextText(tool.toolDefaultContext)].filter(Boolean).join(" · ");

  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 sm:p-4" style={{ ...BORDER, background: "var(--chat-surface)" }} aria-label={`${tool.label} 설정`} data-tool={tool.id}>
      <div className="flex min-w-0 items-center gap-2">
        <TargetLogo target={tool.id} size={20} className={tool.enabled && tool.available ? "" : "opacity-60 grayscale"} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h4 className="min-w-0 truncate text-sm font-semibold">{tool.label}</h4>
          <p className="min-w-0 break-words text-[11px]" style={tool.available ? SECONDARY : { color: "var(--chat-warn)" }} data-role="tool-status">{statusOf(tool)}</p>
        </div>
        <span className={LABEL} style={SECONDARY} aria-hidden="true">사용</span>
        <Switch on={tool.enabled} label={`${tool.label} 사용`} disabled={busy} onChange={(next) => void saveTool({ enabled: next })} />
      </div>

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
            <option value="">{toolDefaultMeta ? `도구가 정함 · ${toolDefaultMeta}` : "정하지 않음 (도구가 정함)"}</option>
            {visible.map((model) => <option key={model.id} value={model.id}>{optionText(model)}</option>)}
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

      <ModelList owner={tool.label} fieldId={fieldId("add")} models={tool.models} defaultModel={tool.defaultModel} modelsNote={tool.modelsNote} busy={busy} onSave={saveTool} />
    </section>
  );
}

/** 단가 입력칸의 글 → 보낼 값. 빈 칸은 null(지움), 숫자가 아니면 "bad". */
function parsePrice(text: string): number | null | "bad" {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 && value <= SERVICE_LIMITS.maxPricePerM ? value : "bad";
}

function priceText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** 서비스 하나. 머리줄(배지·이름·상태·사용)은 늘 보이고, 누르면 주소·키·단가·모델이 펼쳐진다. */
function ServiceCard({
  service,
  busy,
  startOpen,
  onSave,
  onReload,
}: {
  service: ChatServiceSettingsView;
  busy: boolean;
  startOpen: boolean;
  onSave: SaveSettings;
  /** 설정을 다시 읽는다(연결 확인으로 읽은 모델이 목록에 나오게). */
  onReload: () => Promise<void>;
}) {
  const [open, setOpen] = useState(startOpen);
  const [name, setName] = useState(service.name);
  const [url, setUrl] = useState(service.baseUrl);
  const [key, setKey] = useState("");
  const [priceIn, setPriceIn] = useState(priceText(service.priceInputPerM));
  const [priceOut, setPriceOut] = useState(priceText(service.priceOutputPerM));
  const [formError, setFormError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ChatServiceCheckResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fromEnv = service.source === "env";
  const fieldId = (field: string) => `settings-${domId(service.id)}-${field}`;
  const saveService = (patch: ChatServiceSettingsPatch | null) => onSave({ services: { [service.id]: patch } });
  const savedIn = priceText(service.priceInputPerM);
  const savedOut = priceText(service.priceOutputPerM);
  const dirty = name.trim() !== service.name || url.trim() !== service.baseUrl || key !== "" || priceIn.trim() !== savedIn || priceOut.trim() !== savedOut;
  const visible = service.models.filter((model) => !model.hidden);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setResult(null);
    const nextIn = parsePrice(priceIn);
    const nextOut = parsePrice(priceOut);
    if (nextIn === "bad" || nextOut === "bad") {
      setFormError("단가는 0 이상의 숫자로 적어 주십시오.");
      return;
    }
    if ((nextIn === null) !== (nextOut === null)) {
      setFormError("단가는 입력과 출력을 함께 넣거나 함께 비워 주십시오.");
      return;
    }
    setFormError(null);
    const patch: ChatServiceSettingsPatch = {};
    if (name.trim() !== service.name) patch.name = name.trim();
    if (url.trim() !== service.baseUrl) patch.baseUrl = url.trim();
    if (key) patch.apiKey = key;
    if (priceIn.trim() !== savedIn || priceOut.trim() !== savedOut) {
      patch.priceInputPerM = nextIn;
      patch.priceOutputPerM = nextOut;
    }
    const stored = await saveService(patch);
    const next = stored?.settings.services.find((item) => item.id === service.id);
    if (!next) return;
    setKey("");
    // 서버가 다듬은 값(주소 끝의 / 등)으로 맞춘다.
    setName(next.name);
    setUrl(next.baseUrl);
    setPriceIn(priceText(next.priceInputPerM));
    setPriceOut(priceText(next.priceOutputPerM));
  };

  const check = async () => {
    setChecking(true);
    setResult(null);
    try {
      const data = await request<{ result: ChatServiceCheckResult }>(`${API}/check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: service.id }) });
      setResult(data.result);
      // 읽은 모델이 목록과 기본 모델 고르기에 나오게 다시 읽는다.
      if (data.result.ok || data.result.noModelList) await onReload();
    } catch (error) {
      setResult({ ok: false, error: error instanceof Error ? error.message : "확인하지 못했습니다" });
    } finally {
      setChecking(false);
    }
  };

  const keyState = service.apiKeySaved ? "저장됨" : service.apiKeyFromEnv ? "환경변수의 키를 씀" : "없음";
  return (
    <section className="flex min-w-0 flex-col rounded-lg border" style={{ ...BORDER, background: "var(--chat-surface)" }} aria-label={`${service.name} 설정`} data-service={service.id}>
      <div className="flex min-w-0 items-center gap-2 p-3 sm:px-4">
        <TargetLogo target={service.id} name={service.name} size={20} className={service.enabled && service.available ? "" : "opacity-60 grayscale"} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h4 className="min-w-0 truncate text-sm font-semibold">{service.name}</h4>
          <p className="min-w-0 truncate text-[11px]" style={service.available ? SECONDARY : { color: "var(--chat-warn)" }} title={statusOf(service)} data-role="service-status">{statusOf(service)}</p>
        </div>
        <span className={`${LABEL} hidden sm:inline`} style={SECONDARY} aria-hidden="true">사용</span>
        <Switch on={service.enabled} label={`${service.name} 사용`} disabled={busy} onChange={(next) => void saveService({ enabled: next })} />
        <button
          type="button"
          className={ICON_BUTTON}
          style={SECONDARY}
          aria-expanded={open}
          aria-controls={fieldId("body")}
          aria-label={`${service.name} 설정 ${open ? "접기" : "펼치기"}`}
          title={open ? "접기" : "펼치기"}
          onClick={() => setOpen((current) => !current)}
        >
          <ChevronDown size={16} aria-hidden="true" className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
        </button>
      </div>

      {open && (
        <div id={fieldId("body")} className="flex min-w-0 flex-col gap-3 border-t p-3 sm:p-4" style={BORDER}>
          <form className="flex min-w-0 flex-col gap-3" onSubmit={(event) => void save(event)} aria-label={`${service.name} 서버`}>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("name")}>
                <span className={LABEL}>이름</span>
                <input id={fieldId("name")} className={FIELD} style={BORDER} value={name} onChange={(event) => setName(event.target.value)} maxLength={SERVICE_LIMITS.nameChars} required autoComplete="off" />
              </label>
              <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("url")}>
                <span className={LABEL}>서버 주소</span>
                <input
                  id={fieldId("url")}
                  type="url"
                  inputMode="url"
                  className={FIELD}
                  style={BORDER}
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  disabled={fromEnv}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={500}
                  required
                />
              </label>
            </div>
            {fromEnv && <p className="text-[11px]" style={MUTED}>주소는 환경변수 MMC_OPENAI_BASE_URL 의 값입니다. 여기서는 바꾸거나 지울 수 없습니다.</p>}
            <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("key")}>
              <span className={LABEL}>API 키 <span className="font-normal" style={SECONDARY} data-role="key-state">({keyState})</span></span>
              <input
                id={fieldId("key")}
                type="password"
                className={FIELD}
                style={BORDER}
                value={key}
                onChange={(event) => setKey(event.target.value)}
                placeholder={service.apiKeySaved ? "바꾸려면 새 키를 넣습니다" : "서버가 요구할 때만"}
                autoComplete="off"
                maxLength={500}
              />
              <span className="text-[11px]" style={MUTED}>저장한 키는 다시 보여 주지 않습니다. 서버 주소를 바꾸면 저장한 키는 지워집니다.</span>
            </label>
            <div className="grid min-w-0 grid-cols-2 gap-3">
              <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("price-in")}>
                <span className={LABEL}>입력 단가 <span className="font-normal" style={SECONDARY}>($/100만 토큰)</span></span>
                <input id={fieldId("price-in")} inputMode="decimal" className={FIELD} style={BORDER} value={priceIn} onChange={(event) => setPriceIn(event.target.value)} placeholder="비움" autoComplete="off" maxLength={12} />
              </label>
              <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("price-out")}>
                <span className={LABEL}>출력 단가 <span className="font-normal" style={SECONDARY}>($/100만 토큰)</span></span>
                <input id={fieldId("price-out")} inputMode="decimal" className={FIELD} style={BORDER} value={priceOut} onChange={(event) => setPriceOut(event.target.value)} placeholder="비움" autoComplete="off" maxLength={12} />
              </label>
            </div>
            <p className="text-[11px]" style={MUTED}>단가를 비우면 금액 없이 토큰만 보입니다. 넣으면 금액이 &quot;추정&quot;으로 보입니다.</p>
            {formError && <p role="alert" className="break-words text-[12px]" style={{ color: "var(--chat-warn)" }}>{formError}</p>}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button type="submit" className={BUTTON} style={{ ...BORDER, ...(dirty ? { color: "var(--chat-accent)" } : {}) }} disabled={busy || !dirty || !name.trim()}>저장</button>
              <button type="button" className={BUTTON} style={BORDER} disabled={busy || checking || dirty} onClick={() => void check()} title={dirty ? "먼저 저장합니다" : undefined}>
                {checking ? "확인 중…" : "연결 확인"}
              </button>
              {service.apiKeySaved && (
                <button type="button" className={BUTTON} style={BORDER} disabled={busy} onClick={() => void saveService({ clearApiKey: true })}>키 지우기</button>
              )}
              {!fromEnv && !confirmDelete && (
                <button type="button" className={`${BUTTON} ml-auto`} style={{ ...BORDER, color: "var(--chat-warn)" }} disabled={busy} onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={14} aria-hidden="true" />
                  서비스 삭제
                </button>
              )}
              {!fromEnv && confirmDelete && (
                <span className="ml-auto flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label={`${service.name} 삭제 확인`}>
                  <button type="button" className={BUTTON} style={{ borderColor: "var(--chat-warn)", color: "var(--chat-warn)" }} disabled={busy} onClick={() => void saveService(null)}>삭제 확인</button>
                  <button type="button" className={BUTTON} style={BORDER} disabled={busy} onClick={() => setConfirmDelete(false)}>취소</button>
                </span>
              )}
            </div>
            {confirmDelete && <p className="text-[11px]" style={MUTED}>지워도 이 서비스가 한 옛 답은 남습니다. 새 글은 보낼 수 없게 됩니다.</p>}
            {result && (
              <p role="status" className="min-w-0 break-words text-[12px]" style={{ color: result.ok ? "var(--chat-ok)" : "var(--chat-warn)" }} data-role="check-result">
                {result.ok
                  ? `연결됨 — 모델 ${result.modelCount}개${result.models.length ? `: ${result.models.slice(0, 5).join(", ")}${result.modelCount > 5 ? " …" : ""}` : ""}`
                  : result.noModelList
                    ? result.error
                    : `연결하지 못했습니다: ${result.error}`}
              </p>
            )}
          </form>

          <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("model")}>
            <span className={LABEL}>기본 모델</span>
            <select
              id={fieldId("model")}
              className={FIELD}
              style={BORDER}
              value={service.defaultModel ?? ""}
              disabled={busy}
              onChange={(event) => void saveService({ defaultModel: event.target.value || null })}
            >
              <option value="">정하지 않음 (목록의 첫 모델)</option>
              {visible.map((model) => <option key={model.id} value={model.id}>{optionText(model)}</option>)}
            </select>
          </label>

          <ModelList
            owner={service.name}
            fieldId={fieldId("add")}
            models={service.models}
            defaultModel={service.defaultModel}
            modelsNote={service.modelsNote ?? (service.available ? undefined : service.reason)}
            busy={busy}
            pick={{ on: service.pickModels, ...(service.listDefaultModel ? { listDefault: service.listDefaultModel } : {}) }}
            onSave={saveService}
          />
        </div>
      )}
    </section>
  );
}

/** 서비스 추가. 출발점을 고르면 주소(와 비어 있던 이름)를 채운다. 단가는 채우지 않는다. */
function AddService({ busy, onSave, onDone }: { busy: boolean; onSave: SaveSettings; onDone: () => void }) {
  const [preset, setPreset] = useState(SERVICE_PRESETS[0].key);
  const [name, setName] = useState(SERVICE_PRESETS[0].name);
  const [url, setUrl] = useState(SERVICE_PRESETS[0].baseUrl);
  const [key, setKey] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { nameRef.current?.focus(); }, []);

  const pickPreset = (next: string) => {
    const from = SERVICE_PRESETS.find((item) => item.key === preset);
    const to = SERVICE_PRESETS.find((item) => item.key === next);
    if (!to) return;
    setPreset(next);
    // 이름은 손대지 않았을 때(비었거나 앞 출발점의 이름 그대로)만 바꾼다.
    if (!name.trim() || name === from?.name) setName(to.name);
    setUrl(to.baseUrl);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const stored = await onSave({ addService: { name: name.trim(), baseUrl: url.trim(), ...(key ? { apiKey: key } : {}) } });
    if (stored) onDone();
  };

  return (
    <form className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 sm:p-4" style={{ ...BORDER, background: "var(--chat-surface)" }} onSubmit={(event) => void submit(event)} aria-label="서비스 추가">
      <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-preset">
        <span className={LABEL}>출발점</span>
        <select id="settings-add-preset" className={FIELD} style={BORDER} value={preset} onChange={(event) => pickPreset(event.target.value)} disabled={busy}>
          {SERVICE_PRESET_GROUPS.map((group) => (
            <optgroup key={group.key} label={group.label}>
              {SERVICE_PRESETS.filter((item) => item.group === group.key).map((item) => <option key={item.key} value={item.key}>{item.name || "주소를 직접 적기"}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-name">
          <span className={LABEL}>이름</span>
          <input ref={nameRef} id="settings-add-name" className={FIELD} style={BORDER} value={name} onChange={(event) => setName(event.target.value)} maxLength={SERVICE_LIMITS.nameChars} required autoComplete="off" />
        </label>
        <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-url">
          <span className={LABEL}>서버 주소</span>
          <input
            id="settings-add-url"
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
            required
          />
        </label>
      </div>
      <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-key">
        <span className={LABEL}>API 키 <span className="font-normal" style={SECONDARY}>(선택)</span></span>
        <input id="settings-add-key" type="password" className={FIELD} style={BORDER} value={key} onChange={(event) => setKey(event.target.value)} placeholder="서버가 요구할 때만" autoComplete="off" maxLength={500} />
      </label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button type="submit" className={BUTTON} style={{ ...BORDER, color: "var(--chat-accent)" }} disabled={busy || !name.trim() || !url.trim()}>
          <Plus size={14} aria-hidden="true" />
          추가
        </button>
        <button type="button" className={BUTTON} style={BORDER} disabled={busy} onClick={onDone}>취소</button>
      </div>
    </form>
  );
}

/** 설정 화면. 바꾸면 바로 저장하고(글 입력은 저장·추가 버튼), 저장한 값은 다음에 보내는 글부터 쓰인다. */
export function SettingsPanel({ lang, onLanguage, onClose, onChanged }: { lang: Lang; onLanguage: (lang: Lang) => void; onClose: () => void; onChanged: () => void }) {
  const [view, setView] = useState<ChatSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  // 방금 추가한 서비스는 펼친 채로 보인다(연결 확인·모델 고르기가 바로 이어진다).
  const [openId, setOpenId] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const data = await request<{ settings: ChatSettingsView }>(API);
      setView(data.settings);
      setError(null);
      onLanguage(data.settings.language);
    } catch (err) {
      setError(err instanceof Error ? err.message : "설정을 불러오지 못했습니다.");
    }
  }, [onLanguage]);

  useEffect(() => {
    closeRef.current?.focus();
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  const save = useCallback<SaveSettings>(async (patch) => {
    setBusy(true);
    try {
      const data = await request<SaveResult>(API, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      setView(data.settings);
      if (data.createdServiceId) setOpenId(data.createdServiceId);
      setError(null);
      onChanged();
      // 언어를 바꿨으면 화면 전체가 새 언어로 다시 그려진다(설정 화면은 연 채로).
      onLanguage(data.settings.language);
      return data;
    } catch (err) {
      setError(err instanceof Error ? err.message : "저장하지 못했습니다.");
      return null;
    } finally {
      setBusy(false);
    }
  }, [onChanged, onLanguage]);

  const reload = useCallback(async () => {
    await load();
    onChanged();
  }, [load, onChanged]);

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
        {/* 언어: 머리줄 안의 고르는 칸 하나. 이름은 그 언어로 적는다. */}
        <label className="flex shrink-0 items-center gap-1" style={SECONDARY}>
          <Languages size={16} aria-hidden="true" />
          <select
            className={`min-h-11 rounded-md border bg-transparent px-1 text-[16px] transition-colors duration-150 hover:border-[var(--chat-text-muted)] disabled:opacity-40 sm:min-h-8 sm:text-[13px] ${FOCUS}`}
            style={{ ...BORDER, color: "var(--chat-text)" }}
            value={view?.language ?? lang}
            disabled={busy || !view}
            aria-label={t("settings.language")}
            title={t("settings.language")}
            data-role="language"
            onChange={(event) => { if (isLang(event.target.value)) void save({ language: event.target.value }); }}
          >
            {LANGS.map((code) => <option key={code} value={code}>{LANG_NAMES[code]}</option>)}
          </select>
        </label>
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
                  {[...view.tools.map((tool) => ({ id: tool.id as ChatTargetId, label: tool.label, enabled: tool.enabled, service: false })), ...view.services.map((service) => ({ id: service.id as ChatTargetId, label: service.name, enabled: service.enabled, service: true }))].map((item) => {
                    const on = view.defaultTargets.includes(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={on}
                        disabled={busy || !item.enabled}
                        onClick={() => toggleDefault(item.id)}
                        title={item.enabled ? undefined : item.service ? "꺼 둔 서비스입니다" : "꺼 둔 도구입니다"}
                        className={`${BUTTON} min-w-0 max-w-full`}
                        style={on ? { borderColor: "var(--chat-accent)", background: "var(--chat-accent-soft)" } : BORDER}
                      >
                        <TargetLogo target={item.id} name={item.label} size={14} className={item.enabled ? "" : "opacity-60 grayscale"} />
                        <span className="min-w-0 truncate">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px]" style={MUTED}>하나도 고르지 않으면 마지막으로 골랐던 도구가 골라져 있습니다.</p>
              </section>

              <h3 className="pt-2 text-xs font-semibold" style={SECONDARY}>도구</h3>
              {view.tools.map((tool) => <ToolCard key={tool.id} tool={tool} busy={busy} onSave={save} />)}

              <section className="flex min-w-0 flex-col gap-4" aria-label="모델 서비스">
                <div className="flex min-w-0 items-center gap-2 pt-2">
                  <h3 className="min-w-0 flex-1 text-xs font-semibold" style={SECONDARY}>모델 서비스</h3>
                  <button type="button" className={BUTTON} style={BORDER} disabled={busy || adding || view.services.length >= SERVICE_LIMITS.maxServices} onClick={() => setAdding(true)}>
                    <Plus size={14} aria-hidden="true" />
                    서비스 추가
                  </button>
                </div>
                {view.services.length === 0 && !adding && <p className="text-[11px]" style={MUTED}>등록한 서비스가 없습니다. OpenAI 호환 주소를 가진 서버를 추가할 수 있습니다.</p>}
                {view.services.map((service) => <ServiceCard key={service.id} service={service} busy={busy} startOpen={service.id === openId} onSave={save} onReload={reload} />)}
                {adding && <AddService busy={busy} onSave={save} onDone={() => setAdding(false)} />}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
