"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import {
  MODEL_SEARCH_OVER,
  isServiceId,
  matchesModelQuery,
  type ChatModelContext,
  type ChatTargetId,
  type ChatTargetInfo,
} from "@/lib/chat/types";
import { prefModels, sanitizePreference, targetRequiresModel, toggleModel, type TargetPreference } from "@/lib/chat/clientState";
import { contextSourceText, contextText } from "@/lib/chat/modelMeta";
import { TargetLogo, modelLabel, pickDetail, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

export const POPOVER_MAX_PX = 240;

export const SOFT_ACCENT_BORDER = "color-mix(in srgb, var(--chat-accent) 32%, var(--chat-border))";

function optionClass(on: boolean) {
  return `flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[11px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7 ${on ? "font-semibold" : ""}`;
}

/** 칩에 짧게 보일 "모델 · 강도". 기본값이면 비운다. */
export function chipDetail(target: ChatTargetInfo, pref: TargetPreference): string {
  const model = modelLabel(target, pref.model);
  if (!model) return "";
  const more = pref.extraModels?.length ? ` +${pref.extraModels.length}` : "";
  return pref.effort ? `${model} · ${pref.effort}${more}` : `${model}${more}`;
}

/** 모델 줄 오른쪽의 context length("200K"). 근거가 없으면 그리지 않는다. 직접 넣은 값은 title 로 가린다. */
function ContextTag({ context }: { context: ChatModelContext | undefined }) {
  const text = contextText(context);
  if (!context || !text) return null;
  return <span className="shrink-0 text-[10px] font-normal tabular-nums" style={{ color: "var(--chat-text-muted)" }} title={contextSourceText(context)} data-role="model-context">{text}</span>;
}

/**
 * 모델·추론 강도 목록. 대상 칩(위로 열림)과 회의실 자리(아래로 열림)가 함께 쓴다.
 * 가까운 position:relative 조상을 기준으로 놓인다.
 */
export function ModelPopover({
  target,
  pref,
  onChange,
  onClose,
  left,
  placement = "above",
  header,
  multi = false,
}: {
  target: ChatTargetInfo;
  pref: TargetPreference;
  /** 채팅 칩: 서비스는 모델을 여러 개 고를 수 있다(모델마다 따로 답한다). 회의 자리는 한 모델. */
  multi?: boolean;
  onChange: (pref: TargetPreference) => void;
  onClose: () => void;
  left: number;
  /** 기준 줄의 위(기본) 또는 아래. inline 은 떠 있지 않고 놓인 자리에 그대로 그린다(회의 중 자리 패널 안). */
  placement?: "above" | "below" | "inline";
  /** 머리(로고·이름) 자리에 대신 넣을 것. 회의실 자리는 여기에 대상 고르기를 둔다. */
  header?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("[aria-checked='true']")?.focus();
  }, []);
  const models = target.models ?? [];
  const [query, setQuery] = useState("");
  const searchable = models.length > MODEL_SEARCH_OVER;
  const matched = searchable ? models.filter((option) => matchesModelQuery(option, query)) : models;
  const allowDefault = !targetRequiresModel(target);
  const defaultLabel = modelLabel(target, target.defaultModel);
  // "기본" 모델에서 강도를 고르면 도구 기본 모델을 명시해 보낸다(강도는 고른 모델의 목록으로만 검증된다).
  const effortModelId = pref.model ?? (target.defaultModel && models.some((option) => option.id === target.defaultModel) ? target.defaultModel : undefined);
  const effortModel = models.find((option) => option.id === effortModelId);
  const efforts = effortModel?.efforts ?? [];

  const many = multi && isServiceId(target.id);
  const chosen = prefModels(pref);
  const pickModel = (model: string | undefined) => onChange(many && model ? toggleModel(target, pref, model) : sanitizePreference(target, { model, effort: pref.effort }));
  const pickEffort = (effort: string | undefined) => onChange(sanitizePreference(target, { model: effort ? effortModelId : pref.model, effort }));

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t("picker.dialog", { name: target.label })}
      className={placement === "inline"
        ? "flex min-w-0 flex-col gap-1.5"
        : `absolute z-40 flex max-h-[min(70vh,26rem)] flex-col gap-1.5 overflow-y-auto rounded-lg border p-1.5 shadow-[var(--chat-shadow)] ${placement === "below" ? "top-full mt-1.5" : "bottom-full mb-1.5"}`}
      style={placement === "inline"
        ? { color: "var(--chat-text)" }
        : { left, width: `min(${POPOVER_MAX_PX}px, 100%)`, borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
    >
      {header ?? (
        <div className="flex min-w-0 items-center gap-1.5 px-1 pt-0.5">
          <TargetLogo target={target.id} name={target.label} size={12} />
          <strong className="min-w-0 break-words text-[11px]">{target.label}</strong>
        </div>
      )}
      {searchable && (
        <label className="relative flex min-w-0 shrink-0 items-center">
          <span className="sr-only">{t("picker.searchOf", { name: target.label })}</span>
          <Search size={12} aria-hidden="true" className="pointer-events-none absolute left-2" style={{ color: "var(--chat-text-muted)" }} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("picker.search")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={200}
            className="min-h-11 w-full min-w-0 rounded-md border bg-transparent pl-7 pr-2 text-[16px] transition-colors duration-150 hover:border-[var(--chat-text-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-8 sm:text-[12px]"
            style={{ borderColor: "var(--chat-border)" }}
          />
        </label>
      )}
      {many && (
        <p className="px-1 text-[10px]" style={{ color: "var(--chat-text-muted)" }} data-role="multi-hint">
          {chosen.length > 1 ? t("picker.multiCount", { n: chosen.length }) : t("picker.multiHint")}
        </p>
      )}
      <div role={many ? "group" : "radiogroup"} aria-label={t("picker.models")} className="flex min-w-0 flex-col">
        {allowDefault && !query.trim() && (
          <button type="button" role="radio" aria-checked={!pref.model} onClick={() => pickModel(undefined)} className={optionClass(!pref.model)}>
            <span className="min-w-0 flex-1 break-words">{t("model.default")}{defaultLabel ? ` · ${defaultLabel}` : ""}</span>
            <ContextTag context={target.defaultContext} />
            {!pref.model && <Check size={12} aria-hidden="true" style={{ color: "var(--chat-accent)" }} />}
          </button>
        )}
        {matched.map((option) => {
          const on = many ? chosen.includes(option.id) : pref.model === option.id;
          return (
            <button key={option.id} type="button" role={many ? "checkbox" : "radio"} aria-checked={on} onClick={() => pickModel(option.id)} className={optionClass(on)}>
              {many && (
                <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border" style={{ borderColor: on ? "var(--chat-accent)" : "var(--chat-border)", background: on ? "var(--chat-accent)" : "transparent" }} aria-hidden="true">
                  {on && <Check size={10} strokeWidth={3} style={{ color: "var(--chat-surface)" }} />}
                </span>
              )}
              <span className="min-w-0 flex-1 break-words">{option.label}</span>
              {option.free && <span className="shrink-0 rounded-full px-1.5 text-[9px] font-semibold" style={{ background: "var(--chat-accent-soft)", color: "var(--chat-accent)" }}>{t("settings.models.free")}</span>}
              <ContextTag context={option.context} />
              {on && !many && <Check size={12} aria-hidden="true" style={{ color: "var(--chat-accent)" }} />}
            </button>
          );
        })}
        {models.length > 0 && matched.length === 0 && (
          <p className="px-2 py-1 text-[10px]" style={{ color: "var(--chat-text-muted)" }}>{t("picker.noMatch")}</p>
        )}
        {models.length === 0 && (
          <p className="break-words px-2 py-1 text-[10px] [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-muted)" }}>{target.modelsNote ?? t("picker.noList")}</p>
        )}
      </div>
      {efforts.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1 border-t pt-1.5" style={{ borderColor: "var(--chat-border)" }}>
          <div role="radiogroup" aria-label={t("picker.effort")} className="flex min-w-0 flex-wrap gap-1 px-1">
            {[undefined, ...efforts].map((effort) => {
              const on = (pref.effort ?? undefined) === effort;
              const label = effort ?? `${t("model.default")}${effortModel?.defaultEffort ? ` · ${effortModel.defaultEffort}` : ""}`;
              return (
                <button
                  key={effort ?? "__default"}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => pickEffort(effort)}
                  className="inline-flex min-h-11 items-center rounded-full border px-2 text-[10px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:min-h-6"
                  style={{
                    borderColor: on ? SOFT_ACCENT_BORDER : "var(--chat-border)",
                    background: on ? "var(--chat-accent-soft)" : "transparent",
                    color: on ? "var(--chat-text)" : "var(--chat-text-secondary)",
                    fontWeight: on ? 600 : 400,
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 대상 칩. 누르면 선택/해제, 꺾쇠로 모델·추론 강도를 고른다.
 * 팝오버는 칩 줄(전체 폭)을 기준으로 놓고 칩 위치에 맞춰 왼쪽을 조정한다 — 오른쪽 칩에서 열어도 화면 밖으로 나가지 않는다.
 */
export function TargetPicker({
  targets,
  selected,
  onToggle,
  prefs,
  onPrefChange,
  busyTargets,
  onOpenModels,
}: {
  targets: ChatTargetInfo[];
  selected: ReadonlySet<ChatTargetId>;
  onToggle: (id: ChatTargetId) => void;
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onPrefChange: (id: ChatTargetId, pref: TargetPreference) => void;
  busyTargets: ReadonlySet<ChatTargetId>;
  /** 팝오버를 열 때 — 늦게 오는 모델 목록(Agy)을 다시 읽게 한다. */
  onOpenModels?: (id: ChatTargetId) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef<Partial<Record<ChatTargetId, HTMLDivElement | null>>>({});
  const [openId, setOpenId] = useState<ChatTargetId | null>(null);
  const [left, setLeft] = useState(0);

  useLayoutEffect(() => {
    if (!openId) return;
    const row = rowRef.current;
    const chip = chipRefs.current[openId];
    if (!row || !chip) return;
    const width = Math.min(POPOVER_MAX_PX, row.clientWidth);
    // 칩 줄은 가로로 밀리므로(한 줄) 화면 위치의 차이로 잰다.
    const offset = chip.getBoundingClientRect().left - row.getBoundingClientRect().left;
    setLeft(Math.max(0, Math.min(offset, row.clientWidth - width)));
  }, [openId]);

  useEffect(() => {
    if (!openId) return;
    const onPointer = (event: PointerEvent) => {
      if (rowRef.current && !rowRef.current.contains(event.target as Node)) setOpenId(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpenId(null); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [openId]);

  const naming = useTargetNames();
  const unavailable = targets.filter((target) => !target.available);
  const openTarget = targets.find((target) => target.id === openId && target.available);

  return (
    <div className="@container relative min-w-0" ref={rowRef}>
      {/* 칩은 한 줄. 넘치면 가로로 밀어 본다(마우스 휠도 가로로 옮긴다). */}
      <div
        className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain [scrollbar-width:thin] sm:gap-1.5"
        role="group"
        aria-label={t("picker.group")}
        onWheel={(event) => {
          const el = event.currentTarget;
          if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
          el.scrollLeft += event.deltaY;
        }}
        // 줄이 밀리면 열린 모델 고르기의 자리가 어긋나므로 닫는다.
        onScroll={() => { if (openId) setOpenId(null); }}
      >
        {targets.map((target) => {
          const on = selected.has(target.id);
          const busy = busyTargets.has(target.id);
          const pref = sanitizePreference(target, prefs[target.id], true);
          // 한 줄에 들어가게: 모델 이름은 고른 칩에만 보인다(안 고른 칩은 로고와 이름만). context length 는 팝오버에서 본다.
          const detail = target.available && on ? chipDetail(target, pref) : "";
          // 보낼 모델·생각 수준·context length 한 줄. 칩에는 넓을 때만 일부가 보이고, 전체는 읽어 주는 이름과 꺾쇠의 title 에 있다.
          const meta = target.available ? pickDetail(target, pref) : null;
          const name = target.label;
          return (
            <div
              key={target.id}
              ref={(node) => { chipRefs.current[target.id] = node; }}
              className="inline-flex shrink-0 items-stretch rounded-full border transition-colors duration-150"
              style={{
                borderColor: on ? SOFT_ACCENT_BORDER : "var(--chat-border)",
                background: on ? "var(--chat-accent-soft)" : "transparent",
                opacity: target.available ? 1 : 0.5,
              }}
            >
              <button
                type="button"
                aria-pressed={on}
                aria-label={`${name}${meta ? ` (${meta.text})` : ""}${busy ? ` · ${t("state.writing")}` : ""}`}
                disabled={!target.available}
                onClick={() => onToggle(target.id)}
                title={!target.available ? target.reason ?? t("target.unavailable") : on ? t("picker.deselect", { name }) : t("picker.select", { name })}
                className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-l-full py-0.5 pl-1.5 pr-1 text-[11px] font-medium transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:cursor-not-allowed sm:min-h-7 sm:min-w-8 @sm:justify-start @sm:pr-1.5"
                style={{ color: on ? "var(--chat-text)" : "var(--chat-text-muted)" }}
              >
                <span className="relative inline-flex shrink-0">
                  <TargetLogo target={target.id} name={target.label} size={15} className={on ? "" : "opacity-60 grayscale"} />
                  {busy && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border motion-safe:animate-pulse" style={{ background: "var(--chat-accent)", borderColor: "var(--chat-surface)" }} aria-hidden="true" />}
                </span>
                {/* 칩 줄의 실제 폭으로 정한다(컨테이너 쿼리): 좁으면 로고만(선택은 테두리·배경·로고 색), 24rem 이상 짧은 이름,
                    42rem 이상 모델·강도(길면 말줄임). 모델·강도는 팝오버에서 늘 보인다. */}
                <span className="hidden max-w-[14ch] truncate whitespace-nowrap @sm:inline" aria-hidden="true">{naming.short(target.id)}</span>
                {detail && <span className="hidden max-w-24 truncate text-[10px] font-normal @2xl:inline" style={{ color: "var(--chat-text-secondary)" }} aria-hidden="true">{detail}</span>}
              </button>
              {target.available && (
                <button
                  type="button"
                  onClick={() => {
                    const opening = openId !== target.id;
                    setOpenId(opening ? target.id : null);
                    if (opening) onOpenModels?.(target.id);
                  }}
                  aria-expanded={openId === target.id}
                  aria-haspopup="dialog"
                  aria-label={t("picker.chooseOf", { name })}
                  title={meta ? `${t("picker.choose")} · ${meta.text}` : t("picker.choose")}
                  className="inline-flex min-h-11 min-w-9 items-center justify-center rounded-r-full border-l pr-0.5 transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7 sm:min-w-5"
                  style={{ borderColor: on ? SOFT_ACCENT_BORDER : "var(--chat-border)", color: "var(--chat-text-muted)" }}
                >
                  <ChevronDown size={11} aria-hidden="true" className={`transition-transform duration-150 ${openId === target.id ? "rotate-180" : ""}`} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {unavailable.length > 0 && (
        <p className="mt-1 break-words text-[10px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-muted)" }}>
          {unavailable.map((target) => `${target.label}: ${target.reason ?? t("target.unavailable")}`).join(" · ")}
        </p>
      )}
      {openTarget && (
        <ModelPopover
          key={openTarget.id}
          target={openTarget}
          pref={sanitizePreference(openTarget, prefs[openTarget.id], true)}
          onChange={(pref) => onPrefChange(openTarget.id, pref)}
          onClose={() => setOpenId(null)}
          left={left}
          multi
        />
      )}
    </div>
  );
}
