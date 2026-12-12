import fs from "node:fs";
import { readTx } from "./db.ts";
import { resetLocalModelsCache } from "./localTool.ts";
import { modelWithContext, reportedContexts, withModelContext } from "./modelContext.ts";
import { fetchLocalModels } from "./openaiCompat.ts";
import { detectService, detectTarget } from "./service.ts";
import { applySettingsPatch, findService, hiddenModelTest, picksModels, readSettings, resolveServices, serverLanguage, serviceConfig, serviceNotFound, SettingsError, settingsPath, writeSettings, type ModelVisibility, type ResolvedService, type Settings } from "./settings.ts";
import {
  CHAT_TOOL_IDS,
  CHAT_TOOL_LABEL,
  isServiceId,
  type ChatServiceCheckResult,
  type ChatServiceSettingsView,
  type ChatSettingsModel,
  type ChatSettingsView,
  type ChatTargetInfo,
  type ChatToolId,
  type ChatToolSettingsView,
} from "./types.ts";
import { t } from "./i18n/index.ts";
import { currentVersion } from "./updateCheck.ts";

/**
 * 설정 화면이 읽고 쓰는 것. 응답에는 API 키 값을 싣지 않는다 — 저장 여부만.
 */

/**
 * 읽어 온 모델에 숨김 표시를 얹고, 직접 넣은 모델(과 저장한 기본 모델)을 뒤에 더한다.
 * 각 줄에는 context length 를 얹는다(직접 넣은 값 > 마지막 실행이 알려 준 값 > 목록의 값, 없으면 비운다).
 */
function modelRows(info: ChatTargetInfo, saved: ModelVisibility & { modelContext?: Record<string, number> }): ChatSettingsModel[] {
  const isHidden = hiddenModelTest(info, saved);
  const models: ChatSettingsModel[] = (info.models ?? []).map((model) => ({
    id: model.id,
    label: model.label,
    ...(model.efforts?.length ? { efforts: model.efforts } : {}),
    ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    source: "tool",
    hidden: isHidden(model.id),
    ...(model.context ? { context: model.context } : {}),
    ...(model.free ? { free: true } : {}),
  }));
  const known = new Set(models.map((model) => model.id));
  for (const added of [...(saved.defaultModel ? [saved.defaultModel] : []), ...saved.addedModels]) {
    if (known.has(added)) continue;
    known.add(added);
    models.push({ id: added, label: added, source: "added", hidden: false });
  }
  const reported = reportedContexts(info.id);
  return models.map((model) => modelWithContext(model, saved.modelContext, reported));
}

async function toolView(id: ChatToolId, settings: Settings): Promise<ChatToolSettingsView> {
  const tool = settings.tools[id];
  // 끈 도구도 설치·설정 상태는 보여 준다.
  const info = await detectTarget(id, { quick: true });
  const toolDefault = withModelContext(info, tool.modelContext, reportedContexts(id)).defaultContext;
  return {
    id,
    label: CHAT_TOOL_LABEL[id],
    enabled: tool.enabled,
    available: info.available,
    ...(info.reason ? { reason: info.reason } : {}),
    ...(info.modelsNote ? { modelsNote: info.modelsNote } : {}),
    models: modelRows(info, tool),
    ...(tool.defaultModel ? { defaultModel: tool.defaultModel } : {}),
    ...(info.defaultModel ? { toolDefaultModel: info.defaultModel } : {}),
    ...(toolDefault ? { toolDefaultContext: toolDefault } : {}),
    ...(tool.defaultEffort ? { defaultEffort: tool.defaultEffort } : {}),
  };
}

/** 서비스 하나의 화면 값. service.apiKey 는 여기서 버린다 — 저장 여부만 싣는다. */
async function serviceView(service: ResolvedService): Promise<ChatServiceSettingsView> {
  // 끈 서비스도 연결 상태는 보여 준다.
  const info = await detectService(service, { quick: true });
  const models = modelRows(info, service);
  // 방금 목록을 처음 읽어 방식이 정해졌을 수 있다 — 화면에는 지금 적용되는 방식을 알린다.
  const pickModels = picksModels(service.modelMode, info.models?.length ?? 0);
  return {
    id: service.id,
    name: service.name,
    enabled: service.enabled,
    baseUrl: service.baseUrl,
    source: service.source,
    apiKeySaved: service.apiKeySaved,
    apiKeyFromEnv: service.apiKeyFromEnv,
    available: info.available,
    ...(info.reason ? { reason: info.reason } : {}),
    ...(info.modelsNote ? { modelsNote: info.modelsNote } : {}),
    models,
    pickModels,
    ...(service.defaultModel ? { defaultModel: service.defaultModel } : {}),
    ...(info.defaultModel && !service.defaultModel ? { listDefaultModel: info.defaultModel } : {}),
    ...(service.priceInputPerM !== undefined ? { priceInputPerM: service.priceInputPerM } : {}),
    ...(service.priceOutputPerM !== undefined ? { priceOutputPerM: service.priceOutputPerM } : {}),
  };
}

/** 첫 실행인지: 저장한 설정도 대화도 없을 때. 그때는 앱이 설정 화면으로 시작한다. */
export function firstRunOf(input: { settingsSaved: boolean; conversations: number }): boolean {
  return !input.settingsSaved && input.conversations === 0;
}

export function isFirstRun(): boolean {
  try {
    if (fs.existsSync(settingsPath())) return false;
    const row = readTx((db) => db.prepare("SELECT COUNT(*) AS n FROM chat_conversations").get()) as { n?: unknown } | undefined;
    return firstRunOf({ settingsSaved: false, conversations: Number(row?.n ?? 0) });
  } catch {
    // 읽지 못하면 평소대로 채팅으로 시작한다.
    return false;
  }
}

export async function getSettingsView(): Promise<ChatSettingsView> {
  const settings = readSettings();
  const [tools, services] = await Promise.all([
    Promise.all(CHAT_TOOL_IDS.map((id) => toolView(id, settings))),
    Promise.all(resolveServices(settings).map(serviceView)),
  ]);
  return { tools, services, defaultTargets: settings.defaultTargets, language: serverLanguage(), theme: settings.theme ?? "white", updateCheck: settings.updateCheck !== false, appVersion: currentVersion() };
}

/**
 * 바꿀 항목을 검증해 저장한다. 실행 중인 답에는 손대지 않는다 — 다음 실행부터 새 값을 읽는다.
 * 서비스를 새로 넣었으면 그 id 를 createdServiceId 로 함께 돌려준다.
 */
export async function updateSettings(body: unknown): Promise<{ settings: ChatSettingsView; createdServiceId?: string }> {
  const before = readSettings();
  const next = applySettingsPatch(before, body);
  writeSettings(next);
  resetLocalModelsCache();
  const known = new Set(before.services.map((service) => service.id as string));
  const created = next.services.find((service) => !known.has(service.id) && service.id !== "local")?.id;
  return { settings: await getSettingsView(), ...(created ? { createdServiceId: created } : {}) };
}

/** 저장된 서비스 설정으로 모델 목록을 읽어 본다. 답을 만드는 요청은 보내지 않는다. */
export async function checkServiceConnection(id: unknown): Promise<ChatServiceCheckResult> {
  if (!isServiceId(id)) throw new SettingsError(400, `${serviceNotFound()}.`);
  const service = findService(id);
  if (!service) throw new SettingsError(404, `${serviceNotFound()}.`);
  const result = await fetchLocalModels(serviceConfig(service), 6000);
  if (!result.ok) {
    if (!result.noList) return { ok: false, error: result.error };
    // 서버는 답했지만 목록을 주지 않는다 — 모델 ID 를 직접 넣으면 쓸 수 있다.
    const known = new Set([...(service.model ? [service.model] : []), ...service.addedModels]).size;
    return { ok: false, noModelList: true, error: known ? t("service.noModelListKnown", { known }) : t("service.noModelList") };
  }
  // 방금 읽었으니 고르는 곳도 새 목록을 보게 한다.
  resetLocalModelsCache();
  return { ok: true, modelCount: result.ids.length, models: result.ids.slice(0, 20) };
}
