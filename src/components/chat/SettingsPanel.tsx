"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, ChevronDown, Eye, EyeOff, KeyRound, Languages, LogOut, Palette, Pencil, PlugZap, Plus, RefreshCw, Save, Search, Trash2, X } from "lucide-react";
import { LANGS, LANG_NAMES, isLang, t, type Lang } from "@/lib/chat/i18n";

import {
  CHAT_THEMES,
  MODEL_SEARCH_OVER,
  SERVICE_LIMITS,
  SERVICE_PRESET_GROUPS,
  SERVICE_PRESETS,
  matchesModelQuery,
  type ChatAccountLoginView,
  type ChatLoginView,
  type ChatQuota,
  type ChatServiceCheckResult,
  type ChatServiceSettingsPatch,
  type ChatServiceSettingsView,
  type ChatSettingsModel,
  type ChatSettingsPatch,
  type ChatSettingsView,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatToolId,
  type ChatToolLoginView,
  type ChatToolSettingsPatch,
  type ChatToolSettingsView,
} from "@/lib/chat/types";
import type { TargetPreference } from "@/lib/chat/clientState";
import { contextSourceText, contextText, effortRangeText, parseContextInput } from "@/lib/chat/modelMeta";
import { formatTimeSpan, limitName, resetInText } from "@/lib/chat/limitText";
import { ICON_BUTTON, TargetLogo, pickDetail } from "./agentVisual";
import { ModelPopover, POPOVER_MAX_PX } from "./TargetPicker";

/** 화면 색을 바로 바꾼다(다음에 열 때는 서버가 html 에 넣어 준다). */
function applyTheme(theme: string | undefined) {
  if (typeof document !== "undefined" && theme) document.documentElement.dataset.theme = theme;
}

const API = "/api/chat/settings";
const LOGIN_API = "/api/chat/login";
/** 로그인을 기다리는 동안 상태를 다시 묻는 간격. */
const LOGIN_POLL_MS = 1500;
/** 로그인 상태를 읽지 못했을 때 다시 읽는 간격. */
const LOGIN_RETRY_MS = 4000;

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)]";
const BUTTON = `inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-md border px-3 text-[12px] font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 disabled:opacity-40 sm:min-h-8 ${FOCUS}`;
// 입력 글자는 16px — 작은 화면에서 눌렀을 때 화면이 확대되지 않게.
const FIELD = `min-h-11 w-full min-w-0 rounded-md border bg-transparent px-2 text-[16px] transition-colors duration-150 hover:border-[var(--chat-text-muted)] disabled:opacity-40 ${FOCUS}`;
const LABEL = "text-[11px] font-semibold";
const BORDER = { borderColor: "var(--chat-border)" } as const;
const MUTED = { color: "var(--chat-text-muted)" } as const;
const SECONDARY = { color: "var(--chat-text-secondary)" } as const;
const WARN = { color: "var(--chat-warn)" } as const;

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch { /* 본문 없음 */ }
  return t("settings.requestFailed", { status: response.status });
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as T;
}

const JSON_POST = { method: "POST", headers: { "Content-Type": "application/json" } } as const;

interface SaveResult {
  settings: ChatSettingsView;
  createdServiceId?: string;
}

/** 저장하고 새 설정을 돌려준다. 실패하면 null(이유는 화면 위쪽에 나온다). */
type SaveSettings = (patch: ChatSettingsPatch) => Promise<SaveResult | null>;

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
      title={label}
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
      {efforts && <span title={t("settings.models.efforts")}>{efforts}</span>}
    </span>
  );
}

/** context length 를 직접 넣는 칸(모델 한 줄 안에서 이름 자리를 대신한다). 비우고 저장하면 직접 넣은 값을 지운다. */
function ContextEditor({ model, busy, onSave, onClose }: { model: ChatSettingsModel; busy: boolean; onSave: (value: number | null) => Promise<unknown>; onClose: () => void }) {
  const [text, setText] = useState(model.context?.source === "manual" ? String(model.context.tokens) : "");
  const [bad, setBad] = useState(false);
  const name = t("settings.context.name", { name: model.label });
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
          <span id={errorId} className="text-[11px]" style={WARN}>{t("settings.context.bad")}</span>
        ) : (
          <span className="truncate text-[11px]" style={SECONDARY} aria-hidden="true">{name}</span>
        )}
        <input
          autoFocus
          className={FIELD}
          style={bad ? { borderColor: "var(--chat-warn)" } : BORDER}
          value={text}
          onChange={(event) => { setText(event.target.value); setBad(false); }}
          placeholder={t("settings.context.placeholder")}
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
      <button type="submit" className={`${ICON_BUTTON} self-end`} style={SECONDARY} disabled={busy} aria-label={t("settings.context.saveOf", { name: model.label })} title={t("common.save")}>
        <Check size={14} aria-hidden="true" />
      </button>
      <button type="button" className={`${ICON_BUTTON} self-end`} style={SECONDARY} aria-label={t("common.cancel")} title={t("common.cancel")} onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
    </form>
  );
}

/**
 * 고르는 곳에 보일 모델 목록: 숨기기·직접 넣은 모델 지우기·모델 ID 추가·context length 직접 입력. 도구와 서비스가 함께 쓴다.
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
  const [freeOnly, setFreeOnly] = useState(false);
  const [editingContext, setEditingContext] = useState<string | null>(null);
  const added = models.filter((model) => model.source === "added").map((model) => model.id);
  const hidden = models.filter((model) => model.hidden).map((model) => model.id);
  const listed = models.filter((model) => model.source === "tool");
  const shown = listed.filter((model) => !model.hidden).map((model) => model.id);
  const searchable = models.length > MODEL_SEARCH_OVER;
  const hasFree = models.some((model) => model.free);
  const matched = (searchable ? models.filter((model) => matchesModelQuery(model, query)) : models).filter((model) => !freeOnly || model.free);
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
    <div className="flex min-w-0 flex-col gap-1" data-role="model-list">
      <span className={LABEL}>{t("settings.models.heading")}</span>
      {models.length === 0 && <p className="break-words text-[11px]" style={MUTED}>{modelsNote ?? t("settings.models.none")}</p>}
      {models.length > 0 && modelsNote && <p className="break-words text-[11px]" style={MUTED}>{modelsNote}</p>}
      {searchable && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <label className="relative flex min-w-0 flex-1 basis-40 items-center" htmlFor={`${fieldId}-search`}>
            <span className="sr-only">{t("picker.searchOf", { name: owner })}</span>
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-2" style={MUTED} />
            <input
              id={`${fieldId}-search`}
              type="search"
              className={`${FIELD} pl-8`}
              style={BORDER}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("picker.search")}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={200}
            />
          </label>
          {hasFree && (
            <button
              type="button"
              aria-pressed={freeOnly}
              onClick={() => setFreeOnly((on) => !on)}
              className={`inline-flex min-h-11 shrink-0 items-center rounded-full border px-2.5 text-[11px] font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 sm:min-h-7 ${FOCUS}`}
              style={{ borderColor: freeOnly ? "var(--chat-accent)" : "var(--chat-border)", background: freeOnly ? "var(--chat-accent-soft)" : "transparent", color: freeOnly ? "var(--chat-accent)" : "var(--chat-text-secondary)" }}
              data-role="free-only"
            >
              {t("settings.models.freeOnly")}
            </button>
          )}
          <span className="shrink-0 text-[11px]" style={SECONDARY} data-role="model-count">{freeOnly ? t("settings.models.freeCount", { n: models.filter((model) => model.free).length }) : t("settings.models.count", { shown: models.length - hidden.length, total: models.length })}</span>
          {pick && listed.length > 0 && (
            <>
              <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy || (pick.on && shown.every((id) => id === fixedId))} aria-label={t("settings.models.hideAll")} title={t("settings.models.hideAll")} onClick={() => void onSave({ modelMode: "picked", shownModels: [] })}>
                <EyeOff size={14} aria-hidden="true" />
              </button>
              <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy || (!pick.on && hidden.length === 0)} aria-label={t("settings.models.showAll")} title={t("settings.models.showAll")} onClick={() => void onSave({ modelMode: "all", hiddenModels: [] })}>
                <Eye size={14} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      )}
      {searchable && matched.length === 0 && <p className="text-[11px]" style={MUTED}>{t("picker.noMatch")}</p>}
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
                  {model.free && <span className="ml-1.5 rounded-full px-1.5 text-[10px] font-semibold" style={{ background: "var(--chat-accent-soft)", color: "var(--chat-accent)" }}>{t("settings.models.free")}</span>}
                </span>
                <ModelMetaLine model={model} />
              </span>
              {model.source === "added" && <span className="shrink-0 text-[11px]" style={MUTED}>{t("settings.models.added")}</span>}
              {isDefault && <span className="shrink-0 text-[11px]" style={SECONDARY}>{t("model.default")}</span>}
              <button
                type="button"
                className={ICON_BUTTON}
                style={SECONDARY}
                disabled={busy}
                aria-label={t("settings.context.editOf", { name: model.label })}
                title={t("settings.context.edit")}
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
                  aria-label={t("settings.models.deleteOf", { name: model.id })}
                  title={isDefault ? t("settings.models.defaultNoDelete") : t("common.delete")}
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
                  aria-label={t("settings.models.showOf", { name: model.label })}
                  title={isDefault ? t("settings.models.defaultNoHide") : model.hidden ? t("settings.models.hiddenPress") : t("settings.models.shownPress")}
                  onClick={() => void onSave(setHidden(model.id, !model.hidden))}
                >
                  {model.hidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <form className="flex min-w-0 items-center gap-1 pt-1" onSubmit={(event) => void addModel(event)}>
        <label className="flex min-w-0 flex-1 flex-col gap-1" htmlFor={fieldId}>
          <span className="sr-only">{t("settings.models.addOf", { name: owner })}</span>
          <input
            id={fieldId}
            className={FIELD}
            style={BORDER}
            value={newModel}
            onChange={(event) => setNewModel(event.target.value)}
            placeholder={t("settings.models.idPlaceholder")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={200}
          />
        </label>
        <button type="submit" className={ICON_BUTTON} style={SECONDARY} disabled={busy || !newModel.trim()} aria-label={t("settings.models.add")} title={t("settings.models.add")}>
          <Plus size={14} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}

/** 모델 칩에 넣을 모델 목록(숨긴 것은 빼고, 저장한 기본 모델은 숨겼어도 넣는다). */
function pickableModels(models: ChatSettingsModel[], keep: string | undefined, withEfforts: boolean) {
  return models
    .filter((model) => !model.hidden || model.id === keep)
    .map((model) => ({
      id: model.id,
      label: model.label,
      ...(withEfforts && model.efforts?.length ? { efforts: model.efforts } : {}),
      ...(withEfforts && model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      ...(model.context ? { context: model.context } : {}),
    }));
}

/**
 * 도구·서비스 한 줄: 로고 · 이름과 상태 · (로그인) · 모델 칩 · 사용 스위치 · 펼침.
 * 모델 목록은 칩을 누르면 나오고, 나머지 설정은 펼침 안에 있다. 좁은 화면에서는 로그인·칩이 둘째 줄로 내려간다.
 */
function Row({
  rowKey,
  target,
  pref,
  chipText,
  dim,
  status,
  action,
  note,
  enabled,
  busy,
  startOpen = false,
  onPick,
  onSwitch,
  children,
}: {
  rowKey: string;
  /** 칩으로 고를 수 있는 모델 목록을 담은 대상. */
  target: ChatTargetInfo;
  pref: TargetPreference;
  chipText: string;
  dim: boolean;
  status: ReactNode;
  action?: ReactNode;
  /** 줄 아래에 붙는 글(로그인 주소, 실패 이유). */
  note?: ReactNode;
  enabled: boolean;
  busy: boolean;
  startOpen?: boolean;
  onPick: (pref: TargetPreference) => void;
  onSwitch: (next: boolean) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  const [picking, setPicking] = useState(false);
  const [left, setLeft] = useState(0);
  const headRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const name = target.label;
  const bodyId = `settings-${domId(rowKey)}-body`;

  useLayoutEffect(() => {
    if (!picking) return;
    const head = headRef.current;
    const chip = chipRef.current;
    if (!head || !chip) return;
    const width = Math.min(POPOVER_MAX_PX, head.clientWidth);
    setLeft(Math.max(0, Math.min(chip.offsetLeft, head.clientWidth - width)));
  }, [picking]);

  useEffect(() => {
    if (!picking) return;
    // 목록이 화면 아래로 넘어가면 보이는 데까지 올린다.
    headRef.current?.querySelector('[role="dialog"]')?.scrollIntoView({ block: "nearest" });
    const onPointer = (event: PointerEvent) => {
      if (headRef.current && !headRef.current.contains(event.target as Node)) setPicking(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [picking]);

  return (
    <section className="flex min-w-0 flex-col rounded-lg border" style={{ ...BORDER, background: "var(--chat-surface)" }} aria-label={t("settings.of", { name })} data-row={rowKey}>
      <div ref={headRef} className="relative flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 sm:px-4">
        <TargetLogo target={target.id} name={name} size={20} className={dim ? "opacity-60 grayscale" : ""} />
        <div className="flex min-w-0 flex-1 basis-24 flex-col">
          <h4 className="min-w-0 truncate text-sm font-semibold">{name}</h4>
          {status}
        </div>
        <div className="order-last flex min-w-0 basis-full items-center gap-2 pl-7 sm:order-none sm:basis-auto sm:pl-0">
          {action}
          <button
            ref={chipRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={picking}
            aria-label={`${t("settings.modelOf", { name })} (${chipText})`}
            title={chipText}
            disabled={busy}
            onClick={() => setPicking((current) => !current)}
            className={`inline-flex min-h-11 min-w-0 max-w-full items-center gap-1 rounded-full border px-3 text-[12px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 disabled:opacity-40 sm:min-h-8 sm:max-w-64 ${FOCUS}`}
            style={{ ...BORDER, color: "var(--chat-text)" }}
            data-role="model-chip"
          >
            <span className="min-w-0 truncate">{chipText}</span>
            <ChevronDown size={12} aria-hidden="true" className={`shrink-0 transition-transform duration-150 ${picking ? "rotate-180" : ""}`} style={MUTED} />
          </button>
        </div>
        <Switch on={enabled} label={t("settings.useOf", { name })} disabled={busy} onChange={onSwitch} />
        <button
          type="button"
          className={ICON_BUTTON}
          style={SECONDARY}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={open ? t("settings.collapseOf", { name }) : t("settings.expandOf", { name })}
          title={open ? t("common.collapse") : t("common.expand")}
          onClick={() => setOpen((current) => !current)}
          data-role="expand"
        >
          <ChevronDown size={16} aria-hidden="true" className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
        </button>
        {picking && (
          <ModelPopover
            target={target}
            pref={pref}
            onChange={(next) => { setPicking(false); onPick(next); }}
            onClose={() => setPicking(false)}
            left={left}
            placement="below"
          />
        )}
      </div>
      {note}
      {open && (
        <div id={bodyId} className="flex min-w-0 flex-col gap-3 border-t p-3 sm:p-4" style={BORDER}>
          {children}
        </div>
      )}
    </section>
  );
}

/** 펼침 안의 한 줄: 새 대화에서 이 도구·서비스를 처음부터 골라 둘지. */
function FirstPick({ name, on, disabled, onChange }: { name: string; on: boolean; disabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className={`${LABEL} min-w-0 flex-1`}>{t("settings.firstPick")}</span>
      <Switch on={on} label={t("settings.firstPickOf", { name })} disabled={disabled} onChange={onChange} />
    </div>
  );
}

/** 남은 양이 이 값(%) 이하면 경고색으로 그린다(머리줄의 한도 게이지와 같은 기준). */
const LOW_QUOTA_PCT = 20;
/** 읽은 지 이만큼 지난 값에는 언제 값인지 적는다. */
const QUOTA_AGE_NOTE_MS = 120_000;

/**
 * 남은 구독 한도: 창마다 이름 · 막대 · 남은 % · 초기화까지 남은 시간. 묶음이 있는 도구(Agy)는 묶음 이름을 앞에 붙인다.
 * 초기화 시각이 지난 칸은 그리지 않는다. 보일 칸이 없으면 아무것도 그리지 않는다.
 */
function QuotaGauges({ name, quota, pending }: { name: string; quota: ChatQuota | undefined; pending: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const windows = (quota?.windows ?? []).filter((item) => !item.resetsAt || Date.parse(item.resetsAt) > now);
  if (!quota || windows.length === 0) {
    return pending ? <p className="text-[11px]" style={MUTED} role="status" data-role="quota-reading">{t("limit.reading")}</p> : null;
  }
  const age = now - Date.parse(quota.at);
  return (
    <ul className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-[11px]" aria-label={t("limit.quotaOf", { name })} data-role="quota">
      {windows.map((item) => {
        const low = item.remainingPct <= LOW_QUOTA_PCT;
        const reset = resetInText(item.resetsAt, now);
        const pct = `${Math.round(item.remainingPct)}%`;
        return (
          <li key={`${item.group ?? ""}:${item.window}`} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1" title={[t("limit.leftPlain", { window: limitName(item), pct }), reset].filter(Boolean).join(" · ")} data-window={item.window} data-group={item.group ?? ""}>
            <span style={MUTED}>{limitName(item)}</span>
            <span className="h-1 w-10 shrink-0 overflow-hidden rounded-full" style={{ background: "var(--chat-border)" }} aria-hidden="true">
              <span className="block h-full rounded-full transition-[width,background-color] duration-300" style={{ width: `${Math.min(100, Math.max(0, item.remainingPct))}%`, background: low ? "var(--chat-warn)" : "var(--chat-text-secondary)" }} />
            </span>
            <span className="font-semibold" style={low ? WARN : undefined}>{t("limit.pctLeft", { pct })}</span>
            {reset && <span style={MUTED}>· {reset}</span>}
          </li>
        );
      })}
      {Number.isFinite(age) && age >= QUOTA_AGE_NOTE_MS && <li style={MUTED} data-role="quota-age">{t("limit.asOf", { time: formatTimeSpan(age) })}</li>}
    </ul>
  );
}

type LoginActionName = "start" | "cancel" | "logout" | "addAccount" | "selectAccount" | "removeAccount";

/** 로그인 상태와, 그 상태에서 할 수 있는 일(로그인·취소·로그아웃, 계정 추가·고르기·빼기). act 는 됐는지를 돌려준다. */
interface LoginControl {
  view: ChatLoginView | null;
  busy: boolean;
  act: (tool: ChatToolId, action: LoginActionName, extra?: { account?: string; name?: string; confirm?: boolean }) => Promise<boolean>;
}

type LoginStatus = { text: string; state: string; style: { color: string } };

function accountStatus(info: Pick<ChatAccountLoginView, "state" | "waiting">, canLogin: boolean): LoginStatus {
  if (info.waiting) return { text: t("login.waiting"), state: "waiting", style: SECONDARY };
  if (info.state === "in") return { text: t("login.state.in"), state: "in", style: SECONDARY };
  if (info.state === "missing") return { text: t("login.state.missing"), state: "missing", style: WARN };
  if (info.state === "unknown") return { text: t("login.state.unknown"), state: "unknown", style: MUTED };
  // 다른 이름으로 연 화면에서는 버튼 대신 어디서 로그인하는지 적는다.
  return { text: canLogin ? t("login.state.out") : `${t("login.state.out")} · ${t("login.onThisComputer")}`, state: "out", style: WARN };
}

function loginStatus(tool: ChatToolSettingsView, info: ChatToolLoginView | undefined, canLogin: boolean): LoginStatus {
  if (!info) return tool.available ? { text: t("login.checking"), state: "checking", style: MUTED } : { text: tool.reason ?? t("login.state.missing"), state: "missing", style: WARN };
  const status = accountStatus(info, canLogin);
  // 추가한 계정을 쓰는 중이면 그 이름을 앞에 적는다.
  return info.accountName ? { ...status, text: `${info.accountName} · ${status.text}` } : status;
}

const LOGIN_LINK = `min-w-0 break-all text-[11px] underline underline-offset-2 transition-opacity duration-150 hover:opacity-80 active:opacity-70 ${FOCUS}`;
const ACCENT_BUTTON = { borderColor: "var(--chat-accent)", color: "var(--chat-accent)" } as const;
const WARN_BUTTON = { borderColor: "var(--chat-warn)", color: "var(--chat-warn)" } as const;

/**
 * 계정 한 줄: 고르기(동그라미) · 이름 · 로그인 상태 · 로그인/취소/로그아웃 · (추가한 계정이면) 빼기.
 * 아래에 남은 한도, 로그인 주소, 실패 이유, 로그아웃·빼기의 확인 글이 붙는다. 로그아웃과 빼기는 확인을 거친다.
 */
function AccountLine({ tool, account, canLogin, login }: { tool: ChatToolSettingsView; account: ChatAccountLoginView; canLogin: boolean; login: LoginControl }) {
  const [confirming, setConfirming] = useState<"logout" | "remove" | null>(null);
  const name = account.name ?? t("account.system");
  const status = accountStatus(account, canLogin);
  const extra = { account: account.id };
  const confirmText = confirming === "remove"
    ? t("account.confirm.remove", { name })
    : account.id ? t("account.confirm.logoutAdded", { name }) : t("account.confirm.logoutSystem", { tool: tool.label });
  return (
    <li className="flex min-w-0 flex-col gap-1 border-t py-1 first:border-t-0" style={BORDER} data-role="account" data-account={account.id || "system"} data-selected={account.selected ? "1" : "0"}>
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          role="radio"
          aria-checked={account.selected}
          aria-label={t("account.use", { name })}
          title={t("account.use", { name })}
          disabled={login.busy}
          onClick={() => { if (!account.selected) void login.act(tool.id, "selectAccount", extra); }}
          className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 disabled:opacity-40 sm:h-8 sm:w-8 ${FOCUS}`}
          data-role="account-select"
        >
          <span className="flex h-4 w-4 items-center justify-center rounded-full border-2 transition-colors duration-150" style={{ borderColor: account.selected ? "var(--chat-accent)" : "var(--chat-text-muted)" }} aria-hidden="true">
            <span className="h-2 w-2 rounded-full transition-opacity duration-150" style={{ background: "var(--chat-accent)", opacity: account.selected ? 1 : 0 }} />
          </span>
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className={`min-w-0 truncate text-[13px] ${account.selected ? "font-semibold" : ""}`}>{name}</span>
          <span className="min-w-0 break-words text-[11px]" style={status.style} role={status.state === "waiting" ? "status" : undefined} data-role="account-state" data-state={status.state}>{status.text}</span>
        </div>
        {canLogin && account.waiting && (
          <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={login.busy} aria-label={t("login.cancelOf", { name })} title={t("login.cancel")} onClick={() => void login.act(tool.id, "cancel", extra)} data-role="account-login-cancel">
            <X size={14} aria-hidden="true" />
          </button>
        )}
        {canLogin && !account.waiting && account.state === "out" && (
          <button type="button" className={BUTTON} style={ACCENT_BUTTON} disabled={login.busy} aria-label={t("login.buttonOf", { name })} onClick={() => void login.act(tool.id, "start", extra)} data-role="account-login">
            {t("login.button")}
          </button>
        )}
        {canLogin && !account.waiting && account.state === "in" && (
          <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={login.busy} aria-expanded={confirming === "logout"} aria-label={t("account.logoutOf", { name })} title={t("account.logout")} onClick={() => setConfirming((current) => (current === "logout" ? null : "logout"))} data-role="account-logout">
            <LogOut size={14} aria-hidden="true" />
          </button>
        )}
        {canLogin && account.id && (
          <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={login.busy} aria-expanded={confirming === "remove"} aria-label={t("account.removeOf", { name })} title={t("account.remove")} onClick={() => setConfirming((current) => (current === "remove" ? null : "remove"))} data-role="account-remove">
            <Trash2 size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {confirming && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 pb-1 pl-11 sm:pl-9" role="alertdialog" aria-label={confirming === "remove" ? t("account.removeOf", { name }) : t("account.logoutOf", { name })} data-role="account-confirm">
          <p className="min-w-0 flex-1 basis-40 break-words text-[12px]" style={WARN}>{confirmText}</p>
          {/* 두 버튼은 함께 움직인다 — 좁은 화면에서 취소만 따로 한 줄을 차지하지 않게. */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className={BUTTON}
              style={WARN_BUTTON}
              disabled={login.busy}
              onClick={() => { const action = confirming === "remove" ? "removeAccount" : "logout"; setConfirming(null); void login.act(tool.id, action, { ...extra, confirm: true }); }}
              data-role="account-confirm-yes"
            >
              {confirming === "remove" ? t("account.remove") : t("account.logout")}
            </button>
            <button type="button" className={ICON_BUTTON} style={SECONDARY} aria-label={t("common.cancel")} title={t("common.cancel")} onClick={() => setConfirming(null)} data-role="account-confirm-no">
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
      {(account.waiting?.url || account.error || (account.state === "in" && !account.waiting && (account.quota || account.quotaPending))) && (
        <div className="flex min-w-0 flex-col gap-1 pb-1 pl-11 sm:pl-9">
          {account.state === "in" && !account.waiting && <QuotaGauges name={account.name ? `${tool.label} ${account.name}` : tool.label} quota={account.quota} pending={account.quotaPending ?? false} />}
          {account.waiting?.url && (
            <a href={account.waiting.url} target="_blank" rel="noreferrer noopener" className={LOGIN_LINK} style={{ color: "var(--chat-accent)" }} aria-label={`${t("login.openUrl")}: ${account.waiting.url}`} data-role="account-login-url">
              {account.waiting.url}
            </a>
          )}
          {account.error && <p role="alert" className="min-w-0 break-words text-[11px]" style={WARN} data-role="account-error">{account.error}</p>}
        </div>
      )}
    </li>
  );
}

/**
 * 펼침 안의 "계정": 첫 줄은 이 컴퓨터의 로그인(터미널에서 쓰는 그 로그인), 그 아래 추가한 계정들, 끝에 계정 추가.
 * 계정을 추가할 수 없는 도구(Agy)에는 추가가 없다. 로그인·로그아웃·추가·빼기는 이 컴퓨터에서 연 화면에서만 나온다.
 */
function AccountSection({ tool, info, canLogin, login }: { tool: ChatToolSettingsView; info: ChatToolLoginView; canLogin: boolean; login: LoginControl }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    if (await login.act(tool.id, "addAccount", { name })) {
      setName("");
      setAdding(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col" data-role="accounts">
      <span className={LABEL}>{t("account.section")}</span>
      <ul role="radiogroup" aria-label={t("account.sectionOf", { name: tool.label })} className="flex min-w-0 flex-col">
        {info.accounts.map((account) => <AccountLine key={account.id || "system"} tool={tool} account={account} canLogin={canLogin} login={login} />)}
      </ul>
      {info.canAddAccount && canLogin && (adding ? (
        <form onSubmit={(event) => void submit(event)} className="flex min-w-0 items-center gap-1 border-t pt-1" style={BORDER} data-role="account-add-form">
          <input
            ref={inputRef}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            placeholder={t("account.namePlaceholder")}
            aria-label={t("account.nameLabel")}
            autoComplete="off"
            className={FIELD}
            style={BORDER}
            data-role="account-name"
          />
          <button type="submit" className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} disabled={login.busy || !name.trim()} aria-label={t("account.addConfirm")} title={t("account.addConfirm")} data-role="account-add-yes">
            <Check size={16} aria-hidden="true" />
          </button>
          <button type="button" className={ICON_BUTTON} style={SECONDARY} aria-label={t("common.cancel")} title={t("common.cancel")} onClick={() => { setAdding(false); setName(""); }} data-role="account-add-no">
            <X size={14} aria-hidden="true" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          className={`inline-flex min-h-11 min-w-0 items-center gap-2 self-start rounded-md border-t px-1 text-[12px] font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 disabled:opacity-40 sm:min-h-8 ${FOCUS}`}
          style={{ borderColor: "transparent", color: "var(--chat-accent)" }}
          disabled={login.busy}
          aria-label={t("account.addOf", { name: tool.label })}
          onClick={() => setAdding(true)}
          data-role="account-add"
        >
          <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center sm:h-6 sm:w-6"><Plus size={14} aria-hidden="true" /></span>
          {t("account.add")}
        </button>
      ))}
    </div>
  );
}

function ToolRow({ tool, busy, firstPick, login, onSave, onFirstPick }: { tool: ChatToolSettingsView; busy: boolean; firstPick: boolean; login: LoginControl; onSave: SaveSettings; onFirstPick: (next: boolean) => void }) {
  const saveTool = (patch: ChatToolSettingsPatch) => onSave({ tools: { [tool.id]: patch } });
  const info = login.view?.tools.find((item) => item.id === tool.id);
  const canLogin = login.view?.canLogin ?? false;
  const status = loginStatus(tool, info, canLogin);
  const target: ChatTargetInfo = {
    id: tool.id,
    label: tool.label,
    available: true,
    models: pickableModels(tool.models, tool.defaultModel, true),
    ...(tool.toolDefaultModel ? { defaultModel: tool.toolDefaultModel } : {}),
    ...(tool.toolDefaultContext ? { defaultContext: tool.toolDefaultContext } : {}),
    ...(tool.modelsNote ? { modelsNote: tool.modelsNote } : {}),
  };
  const pref: TargetPreference = { ...(tool.defaultModel ? { model: tool.defaultModel } : {}), ...(tool.defaultEffort ? { effort: tool.defaultEffort } : {}) };

  // 줄의 로그인·취소는 지금 쓰는 계정의 것이다.
  const current = { account: info?.accounts.find((item) => item.selected)?.id ?? "" };
  const action = info?.waiting ? (
    <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={login.busy} aria-label={t("login.cancelOf", { name: tool.label })} title={t("login.cancel")} onClick={() => void login.act(tool.id, "cancel", current)} data-role="login-cancel">
      <X size={14} aria-hidden="true" />
    </button>
  ) : info?.state === "out" && canLogin ? (
    <button type="button" className={BUTTON} style={{ borderColor: "var(--chat-accent)", color: "var(--chat-accent)" }} disabled={login.busy} aria-label={t("login.buttonOf", { name: tool.label })} onClick={() => void login.act(tool.id, "start", current)} data-role="login">
      {t("login.button")}
    </button>
  ) : null;

  const showQuota = info?.state === "in" && !info.waiting && (info.quota || info.quotaPending);
  const note = info?.waiting?.url || info?.error || showQuota ? (
    <div className="flex min-w-0 flex-col gap-1 pb-2 pl-10 pr-3 sm:pl-11 sm:pr-4">
      {showQuota && <QuotaGauges name={tool.label} quota={info.quota} pending={info.quotaPending ?? false} />}
      {info.waiting?.url && (
        <a href={info.waiting.url} target="_blank" rel="noreferrer noopener" className={`min-w-0 break-all text-[11px] underline underline-offset-2 transition-opacity duration-150 hover:opacity-80 active:opacity-70 ${FOCUS}`} style={{ color: "var(--chat-accent)" }} aria-label={`${t("login.openUrl")}: ${info.waiting.url}`} data-role="login-url">
          {info.waiting.url}
        </a>
      )}
      {info.error && <p role="alert" className="min-w-0 break-words text-[11px]" style={WARN} data-role="login-error">{info.error}</p>}
    </div>
  ) : null;

  return (
    <Row
      rowKey={tool.id}
      target={target}
      pref={pref}
      chipText={pickDetail(target, pref).text}
      dim={!(tool.enabled && tool.available)}
      status={<p className="min-w-0 break-words text-[11px]" style={status.style} role={status.state === "waiting" ? "status" : undefined} data-role="login-state" data-state={status.state}>{status.text}</p>}
      action={action}
      note={note}
      enabled={tool.enabled}
      busy={busy}
      onPick={(next) => void saveTool({ defaultModel: next.model ?? null, defaultEffort: next.effort ?? null })}
      onSwitch={(next) => void saveTool({ enabled: next })}
    >
      {info && <AccountSection tool={tool} info={info} canLogin={canLogin} login={login} />}
      <FirstPick name={tool.label} on={firstPick} disabled={busy || !tool.enabled} onChange={onFirstPick} />
      <ModelList owner={tool.label} fieldId={`settings-${tool.id}-add`} models={tool.models} defaultModel={tool.defaultModel} modelsNote={tool.modelsNote} busy={busy} onSave={saveTool} />
    </Row>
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

/** 서버 주소에서 화면에 보일 부분(호스트). 읽지 못하면 그대로. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

/** 서비스의 서버 주소·키·단가. 마지막 줄에는 결과 글과 아이콘 버튼(저장·연결 확인·키 지우기·삭제)이 함께 있다. */
function ServiceForm({ service, busy, onSave, onReload }: { service: ChatServiceSettingsView; busy: boolean; onSave: SaveSettings; onReload: () => Promise<void> }) {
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

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setResult(null);
    const nextIn = parsePrice(priceIn);
    const nextOut = parsePrice(priceOut);
    if (nextIn === "bad" || nextOut === "bad") {
      setFormError(t("settings.service.priceBad"));
      return;
    }
    if ((nextIn === null) !== (nextOut === null)) {
      setFormError(t("settings.service.pricePair"));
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
      const data = await request<{ result: ChatServiceCheckResult }>(`${API}/check`, { ...JSON_POST, body: JSON.stringify({ id: service.id }) });
      setResult(data.result);
      // 읽은 모델이 목록과 모델 칩에 나오게 다시 읽는다.
      if (data.result.ok || data.result.noModelList) await onReload();
    } catch (error) {
      setResult({ ok: false, error: error instanceof Error ? error.message : t("settings.service.checkFailed") });
    } finally {
      setChecking(false);
    }
  };

  const keyState = service.apiKeySaved ? t("settings.service.keySaved") : service.apiKeyFromEnv ? t("settings.service.keyEnv") : t("settings.service.keyNone");
  const resultText = result
    ? result.ok
      ? `${t("settings.service.connected", { count: result.modelCount })}${result.models.length ? `: ${result.models.slice(0, 5).join(", ")}${result.modelCount > 5 ? " …" : ""}` : ""}`
      : result.noModelList
        ? result.error
        : t("settings.service.connectFailed", { reason: result.error })
    : null;

  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={(event) => void save(event)} aria-label={t("settings.service.serverOf", { name: service.name })}>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("name")}>
          <span className={LABEL}>{t("settings.service.name")}</span>
          <input id={fieldId("name")} className={FIELD} style={BORDER} value={name} onChange={(event) => setName(event.target.value)} maxLength={SERVICE_LIMITS.nameChars} required autoComplete="off" />
        </label>
        <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("url")}>
          <span className={LABEL}>{t("settings.service.url")}</span>
          <input
            id={fieldId("url")}
            type="url"
            inputMode="url"
            className={FIELD}
            style={BORDER}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            disabled={fromEnv}
            title={fromEnv ? t("settings.service.envNote") : undefined}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={500}
            required
          />
        </label>
      </div>
      {fromEnv && <p className="text-[11px]" style={MUTED}>{t("settings.service.envNote")}</p>}
      <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
        <label className="col-span-2 flex min-w-0 flex-col gap-1" htmlFor={fieldId("key")}>
          <span className={LABEL}>{t("settings.service.key")} <span className="font-normal" style={SECONDARY} data-role="key-state">({keyState})</span></span>
          <input
            id={fieldId("key")}
            type="password"
            className={FIELD}
            style={BORDER}
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder={service.apiKeySaved ? t("settings.service.keyReplace") : t("settings.service.keyOptional")}
            autoComplete="off"
            maxLength={500}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("price-in")}>
          <span className={`${LABEL} truncate`} title={t("settings.service.priceUnit")}>{t("settings.service.priceIn")} <span className="font-normal" style={SECONDARY}>$/1M</span></span>
          <input id={fieldId("price-in")} inputMode="decimal" className={FIELD} style={BORDER} value={priceIn} onChange={(event) => setPriceIn(event.target.value)} placeholder={t("settings.service.priceEmpty")} title={t("settings.service.priceUnit")} autoComplete="off" maxLength={12} />
        </label>
        <label className="flex min-w-0 flex-col gap-1" htmlFor={fieldId("price-out")}>
          <span className={`${LABEL} truncate`} title={t("settings.service.priceUnit")}>{t("settings.service.priceOut")} <span className="font-normal" style={SECONDARY}>$/1M</span></span>
          <input id={fieldId("price-out")} inputMode="decimal" className={FIELD} style={BORDER} value={priceOut} onChange={(event) => setPriceOut(event.target.value)} placeholder={t("settings.service.priceEmpty")} title={t("settings.service.priceUnit")} autoComplete="off" maxLength={12} />
        </label>
      </div>
      {/* 결과 글과 버튼이 한 줄에 있다(버튼만 있는 줄을 따로 두지 않는다). */}
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1 text-[12px]">
          {formError ? (
            <p role="alert" className="break-words" style={WARN}>{formError}</p>
          ) : confirmDelete ? (
            <p className="break-words text-[11px]" style={MUTED}>{t("settings.service.deleteNote")}</p>
          ) : checking ? (
            <p role="status" style={SECONDARY}>{t("settings.service.checking")}</p>
          ) : resultText ? (
            <p role="status" className="break-words" style={{ color: result?.ok ? "var(--chat-ok)" : "var(--chat-warn)" }} data-role="check-result">{resultText}</p>
          ) : null}
        </div>
        {confirmDelete ? (
          <span className="flex shrink-0 items-center gap-1" role="group" aria-label={t("settings.service.deleteConfirmOf", { name: service.name })}>
            <button type="button" className={ICON_BUTTON} style={WARN} disabled={busy} aria-label={t("settings.service.deleteConfirm")} title={t("settings.service.deleteConfirm")} onClick={() => void saveService(null)} data-role="delete-confirm">
              <Check size={14} aria-hidden="true" />
            </button>
            <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy} aria-label={t("common.cancel")} title={t("common.cancel")} onClick={() => setConfirmDelete(false)}>
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        ) : (
          <>
            <button type="submit" className={ICON_BUTTON} style={dirty ? { color: "var(--chat-accent)" } : SECONDARY} disabled={busy || !dirty || !name.trim()} aria-label={t("settings.service.saveOf", { name: service.name })} title={t("common.save")} data-role="save">
              <Save size={14} aria-hidden="true" />
            </button>
            <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy || checking || dirty} aria-label={t("settings.service.checkOf", { name: service.name })} title={dirty ? t("settings.service.saveFirst") : t("settings.service.check")} onClick={() => void check()} data-role="check">
              <PlugZap size={14} aria-hidden="true" />
            </button>
            {service.apiKeySaved && (
              <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy} aria-label={t("settings.service.clearKeyOf", { name: service.name })} title={t("settings.service.clearKey")} onClick={() => void saveService({ clearApiKey: true })} data-role="clear-key">
                <KeyRound size={14} aria-hidden="true" />
              </button>
            )}
            {!fromEnv && (
              <button type="button" className={ICON_BUTTON} style={WARN} disabled={busy} aria-label={t("settings.service.deleteOf", { name: service.name })} title={t("settings.service.delete")} onClick={() => setConfirmDelete(true)} data-role="delete">
                <Trash2 size={14} aria-hidden="true" />
              </button>
            )}
          </>
        )}
      </div>
    </form>
  );
}

function ServiceRow({
  service,
  busy,
  startOpen,
  firstPick,
  onSave,
  onReload,
  onFirstPick,
}: {
  service: ChatServiceSettingsView;
  busy: boolean;
  startOpen: boolean;
  firstPick: boolean;
  onSave: SaveSettings;
  /** 설정을 다시 읽는다(연결 확인으로 읽은 모델이 목록에 나오게). */
  onReload: () => Promise<void>;
  onFirstPick: (next: boolean) => void;
}) {
  const saveService = (patch: ChatServiceSettingsPatch | null) => onSave({ services: { [service.id]: patch } });
  const models = pickableModels(service.models, service.defaultModel, false);
  // 정하지 않았으면 목록의 첫 모델이 쓰인다 — 칩에는 그 이름을 그대로 보인다.
  const modelId = service.defaultModel ?? (models.some((model) => model.id === service.listDefaultModel) ? service.listDefaultModel : models[0]?.id);
  const note = service.modelsNote ?? (service.available ? undefined : service.reason);
  const target: ChatTargetInfo = {
    id: service.id,
    label: service.name,
    available: true,
    requiresModel: true,
    models,
    ...(modelId ? { defaultModel: modelId } : {}),
    ...(note ? { modelsNote: note } : {}),
  };
  const pref: TargetPreference = modelId ? { model: modelId } : {};

  return (
    <Row
      rowKey={service.id}
      target={target}
      pref={pref}
      chipText={modelId ? pickDetail(target, pref).text : t("settings.noModel")}
      dim={!(service.enabled && service.available)}
      status={
        <p className="min-w-0 truncate text-[11px]" style={service.available ? SECONDARY : WARN} title={service.available ? service.baseUrl : service.reason} data-role="service-status">
          {service.available ? hostOf(service.baseUrl) : service.reason ?? t("target.unavailable")}
        </p>
      }
      enabled={service.enabled}
      busy={busy}
      startOpen={startOpen}
      onPick={(next) => void saveService({ defaultModel: next.model ?? null })}
      onSwitch={(next) => void saveService({ enabled: next })}
    >
      <FirstPick name={service.name} on={firstPick} disabled={busy || !service.enabled} onChange={onFirstPick} />
      <ServiceForm service={service} busy={busy} onSave={onSave} onReload={onReload} />
      <ModelList
        owner={service.name}
        fieldId={`settings-${domId(service.id)}-add`}
        models={service.models}
        defaultModel={service.defaultModel}
        modelsNote={note}
        busy={busy}
        pick={{ on: service.pickModels, ...(service.listDefaultModel ? { listDefault: service.listDefaultModel } : {}) }}
        onSave={saveService}
      />
    </Row>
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
    // 모델 목록을 주지 않는 서비스는 출발점에 적힌 모델을 넣어 둔다(주소를 바꾸지 않았을 때만).
    const from = SERVICE_PRESETS.find((item) => item.key === preset);
    const models = from?.models && url.trim() === from.baseUrl ? [...from.models] : [];
    const stored = await onSave({ addService: { name: name.trim(), baseUrl: url.trim(), ...(key ? { apiKey: key } : {}), ...(models.length ? { addedModels: models } : {}) } });
    if (stored) onDone();
  };

  return (
    <form className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 sm:p-4" style={{ ...BORDER, background: "var(--chat-surface)" }} onSubmit={(event) => void submit(event)} aria-label={t("settings.service.add")} data-role="add-service">
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-preset">
          <span className={LABEL}>{t("settings.service.preset")}</span>
          <select id="settings-add-preset" className={FIELD} style={BORDER} value={preset} onChange={(event) => pickPreset(event.target.value)} disabled={busy}>
            {SERVICE_PRESET_GROUPS.map((group) => (
              <optgroup key={group.key} label={group.label}>
                {SERVICE_PRESETS.filter((item) => item.group === group.key).map((item) => <option key={item.key} value={item.key}>{item.name || t("settings.service.presetCustom")}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-name">
          <span className={LABEL}>{t("settings.service.name")}</span>
          <input ref={nameRef} id="settings-add-name" className={FIELD} style={BORDER} value={name} onChange={(event) => setName(event.target.value)} maxLength={SERVICE_LIMITS.nameChars} required autoComplete="off" />
        </label>
      </div>
      <label className="flex min-w-0 flex-col gap-1" htmlFor="settings-add-url">
        <span className={LABEL}>{t("settings.service.url")}</span>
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
      {/* 키 칸과 같은 줄에 추가·취소가 있다. */}
      <div className="flex min-w-0 items-end gap-1">
        <label className="flex min-w-0 flex-1 flex-col gap-1" htmlFor="settings-add-key">
          <span className={LABEL}>{t("settings.service.key")} <span className="font-normal" style={SECONDARY}>({t("settings.service.optional")})</span></span>
          <input id="settings-add-key" type="password" className={FIELD} style={BORDER} value={key} onChange={(event) => setKey(event.target.value)} placeholder={t("settings.service.keyOptional")} autoComplete="off" maxLength={500} />
        </label>
        <button type="submit" className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} disabled={busy || !name.trim() || !url.trim()} aria-label={t("settings.service.add")} title={t("settings.service.add")} data-role="add-confirm">
          <Check size={16} aria-hidden="true" />
        </button>
        <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy} aria-label={t("common.cancel")} title={t("common.cancel")} onClick={onDone}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </form>
  );
}

/**
 * 설정 화면. 구독 도구가 위, API 서비스가 아래. 바꾸면 바로 저장하고(글 입력은 저장·추가 버튼), 저장한 값은 다음에 보내는 글부터 쓰인다.
 * firstRun 이면 닫기 대신 "시작"이 있다 — 저장된 설정도 대화도 없을 때 앱이 이 화면으로 시작한다.
 */
export function SettingsPanel({
  lang,
  firstRun = false,
  onLanguage,
  onClose,
  onChanged,
}: {
  lang: Lang;
  firstRun?: boolean;
  onLanguage: (lang: Lang) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState<ChatSettingsView | null>(null);
  const [login, setLogin] = useState<ChatLoginView | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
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
      applyTheme(data.settings.theme);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.loadFailed"));
    }
  }, [onLanguage]);

  const loadLogin = useCallback(async (fresh = false) => {
    try {
      const data = await request<{ login: ChatLoginView }>(`${LOGIN_API}${fresh ? "?fresh=1" : ""}`);
      setLogin(data.login);
    } catch {
      /* 다음에 다시 읽는다 — 상태는 "확인 중"으로 남는다 */
    }
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
    // 화면을 열 때는 로그인 상태를 새로 묻는다(조금 전에 읽은 값을 쓰지 않는다).
    const timer = setTimeout(() => { void load(); void loadLogin(true); }, 0);
    return () => clearTimeout(timer);
  }, [load, loadLogin]);

  // 로그인 상태를 읽지 못했으면 조금 뒤에 다시 읽는다.
  useEffect(() => {
    if (login) return;
    const timer = setInterval(() => void loadLogin(true), LOGIN_RETRY_MS);
    return () => clearInterval(timer);
  }, [login, loadLogin]);

  // 로그인을 기다리는 동안, 그리고 남은 한도를 도구에 묻는 동안 상태를 다시 묻는다. 로그인이 끝나면 설정도 다시 읽는다(모델 목록이 달라질 수 있다).
  const quotaPending = login?.tools.some((item) => item.quotaPending) ?? false;
  useEffect(() => {
    if (!quotaPending) return;
    const timer = setInterval(() => void loadLogin(), LOGIN_POLL_MS);
    return () => clearInterval(timer);
  }, [quotaPending, loadLogin]);
  const waiting = login?.tools.some((item) => item.accounts.some((account) => account.waiting)) ?? false;
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (waiting) {
      wasWaiting.current = true;
      const timer = setInterval(() => void loadLogin(), LOGIN_POLL_MS);
      return () => clearInterval(timer);
    }
    if (!wasWaiting.current) return;
    wasWaiting.current = false;
    const timer = setTimeout(() => { void load(); onChanged(); }, 0);
    return () => clearTimeout(timer);
  }, [waiting, load, loadLogin, onChanged]);

  const actLogin = useCallback<LoginControl["act"]>(async (tool, action, extra) => {
    setLoginBusy(true);
    try {
      const data = await request<{ login: ChatLoginView }>(LOGIN_API, { ...JSON_POST, body: JSON.stringify({ tool, action, ...extra }) });
      setLogin(data.login);
      setError(null);
      // 계정을 고르거나 빼거나 로그아웃하면 모델 목록과 쓸 수 있는지가 달라질 수 있다 — 설정과 고르는 곳을 다시 읽는다.
      if (action !== "start" && action !== "cancel" && action !== "addAccount") { void load(); onChanged(); }
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("login.error.read"));
      // 거절된 뒤의 상태(로그아웃하지 못했다는 이유 등)를 다시 읽는다.
      void loadLogin();
      return false;
    } finally {
      setLoginBusy(false);
    }
  }, [load, loadLogin, onChanged]);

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
      applyTheme(data.settings.theme);
      return data;
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
      return null;
    } finally {
      setBusy(false);
    }
  }, [onChanged, onLanguage]);

  const reload = useCallback(async () => {
    await load();
    onChanged();
  }, [load, onChanged]);

  const setFirstPick = (id: ChatTargetId, on: boolean) => {
    if (!view) return;
    const rest = view.defaultTargets.filter((item) => item !== id);
    void save({ defaultTargets: on ? [...rest, id] : rest });
  };

  // "시작": 지금 보이는 언어를 설정에 적어 저장한다 — 설정 파일이 생기므로 다음부터는 채팅으로 시작한다.
  const start = async () => {
    if (await save({ language: view?.language ?? lang })) onClose();
  };

  const loginControl: LoginControl = { view: login, busy: loginBusy, act: actLogin };

  return (
    <div
      className="fixed inset-0 z-50 flex min-w-0 flex-col pt-[env(safe-area-inset-top)]"
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      style={{ background: "var(--chat-bg)", color: "var(--chat-text)" }}
      onKeyDown={(event) => { if (event.key === "Escape" && !firstRun) onClose(); }}
      data-first-run={firstRun ? "true" : undefined}
    >
      <header className="flex min-h-12 min-w-0 shrink-0 items-center gap-2 border-b px-3 sm:min-h-14 sm:px-4" style={{ ...BORDER, background: "var(--chat-surface)" }}>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t("settings.title")}</h2>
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
        <label className="flex shrink-0 items-center gap-1" style={SECONDARY}>
          <Palette size={16} aria-hidden="true" />
          <select
            className={`min-h-11 rounded-md border bg-transparent px-1 text-[16px] transition-colors duration-150 hover:border-[var(--chat-text-muted)] disabled:opacity-40 sm:min-h-8 sm:text-[13px] ${FOCUS}`}
            style={{ ...BORDER, color: "var(--chat-text)", background: "var(--chat-surface)" }}
            value={view?.theme ?? "white"}
            disabled={busy || !view}
            aria-label={t("settings.theme")}
            title={t("settings.theme")}
            data-role="theme"
            onChange={(event) => { const next = event.target.value === "dark" ? "dark" : "white"; applyTheme(next); void save({ theme: next }); }}
          >
            {CHAT_THEMES.map((code) => <option key={code} value={code}>{t(code === "dark" ? "settings.theme.dark" : "settings.theme.white")}</option>)}
          </select>
        </label>
        <button type="button" className={ICON_BUTTON} style={SECONDARY} onClick={() => { void load(); void loadLogin(true); }} aria-label={t("settings.reload")} title={t("settings.reloadShort")}>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        {firstRun ? (
          <button
            ref={closeRef}
            type="button"
            className={`inline-flex min-h-11 shrink-0 items-center justify-center rounded-md px-4 text-[13px] font-semibold transition-opacity duration-150 hover:opacity-90 active:opacity-70 disabled:opacity-40 sm:min-h-8 ${FOCUS}`}
            style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
            disabled={busy || !view}
            onClick={() => void start()}
            data-role="start"
          >
            {t("settings.start")}
          </button>
        ) : (
          <button ref={closeRef} type="button" className={ICON_BUTTON} style={SECONDARY} onClick={onClose} aria-label={t("settings.close")} title={t("common.close")}>
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-4 pb-[calc(env(safe-area-inset-bottom)+16px)] md:px-5">
        <div className="mx-auto flex w-full min-w-0 max-w-[720px] flex-col gap-2">
          {error && <p role="alert" className="min-w-0 break-words rounded-md border px-3 py-2 text-[12px]" style={{ borderColor: "var(--chat-warn)", color: "var(--chat-warn)" }}>{error}</p>}
          {!view && !error && <p role="status" className="text-xs" style={SECONDARY}>{t("settings.loading")}</p>}
          {view && (
            <>
              <section className="flex min-w-0 flex-col gap-2" aria-label={t("settings.group.tools")} data-role="tools">
                <h3 className="text-xs font-semibold" style={SECONDARY}>{t("settings.group.tools")}</h3>
                {view.tools.map((tool) => (
                  <ToolRow key={tool.id} tool={tool} busy={busy} firstPick={view.defaultTargets.includes(tool.id)} login={loginControl} onSave={save} onFirstPick={(next) => setFirstPick(tool.id, next)} />
                ))}
              </section>

              <section className="flex min-w-0 flex-col gap-2 pt-4" aria-label={t("settings.group.services")} data-role="services">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="min-w-0 flex-1 text-xs font-semibold" style={SECONDARY}>{t("settings.group.services")}</h3>
                  <button type="button" className={ICON_BUTTON} style={SECONDARY} disabled={busy || adding || view.services.length >= SERVICE_LIMITS.maxServices} aria-label={t("settings.service.add")} title={t("settings.service.add")} onClick={() => setAdding(true)} data-role="add-service-open">
                    <Plus size={16} aria-hidden="true" />
                  </button>
                </div>
                {view.services.map((service) => (
                  <ServiceRow key={service.id} service={service} busy={busy} startOpen={service.id === openId} firstPick={view.defaultTargets.includes(service.id)} onSave={save} onReload={reload} onFirstPick={(next) => setFirstPick(service.id, next)} />
                ))}
                {adding && <AddService busy={busy} onSave={save} onDone={() => setAdding(false)} />}
              </section>

              <section className="flex min-w-0 flex-col gap-2 pt-4" aria-label={t("settings.group.app")} data-role="app">
                <h3 className="text-xs font-semibold" style={SECONDARY}>{t("settings.group.app")}</h3>
                <div className="flex min-w-0 items-center gap-2 rounded-md border px-3 py-1" style={{ ...BORDER, background: "var(--chat-surface)" }}>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold">{t("settings.updateCheck")}</div>
                    <div className="text-[12px]" style={SECONDARY}>{t("settings.updateCheck.note", { current: view.appVersion })}</div>
                  </div>
                  <Switch on={view.updateCheck} label={t("settings.updateCheck")} disabled={busy} onChange={(next) => void save({ updateCheck: next })} />
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
