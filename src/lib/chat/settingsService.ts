import { resetLocalModelsCache } from "./localTool.ts";
import { fetchLocalModels, NOT_CONFIGURED } from "./openaiCompat.ts";
import { detectTarget } from "./service.ts";
import { applySettingsPatch, readSettings, resolveLocalConfig, writeSettings, type Settings } from "./settings.ts";
import { CHAT_TARGET_IDS, CHAT_TARGET_LABEL, type ChatLocalCheckResult, type ChatSettingsModel, type ChatSettingsView, type ChatToolSettingsView } from "./types.ts";

/**
 * 설정 화면이 읽고 쓰는 것. 응답에는 API 키 값을 싣지 않는다 — 저장 여부만.
 */

async function toolView(id: (typeof CHAT_TARGET_IDS)[number], settings: Settings): Promise<ChatToolSettingsView> {
  const tool = settings.tools[id];
  // 끈 도구도 설치·설정 상태는 보여 준다.
  const info = await detectTarget(id, { quick: true });
  const hidden = new Set(tool.hiddenModels);
  const models: ChatSettingsModel[] = (info.models ?? []).map((model) => ({
    id: model.id,
    label: model.label,
    ...(model.efforts?.length ? { efforts: model.efforts } : {}),
    source: "tool",
    hidden: hidden.has(model.id) && model.id !== tool.defaultModel,
  }));
  const known = new Set(models.map((model) => model.id));
  for (const added of [...(tool.defaultModel ? [tool.defaultModel] : []), ...tool.addedModels]) {
    if (known.has(added)) continue;
    known.add(added);
    models.push({ id: added, label: added, source: "added", hidden: false });
  }
  return {
    id,
    label: CHAT_TARGET_LABEL[id],
    enabled: tool.enabled,
    available: info.available,
    ...(info.reason ? { reason: info.reason } : {}),
    ...(info.modelsNote ? { modelsNote: info.modelsNote } : {}),
    models,
    ...(tool.defaultModel ? { defaultModel: tool.defaultModel } : {}),
    ...(info.defaultModel ? { toolDefaultModel: info.defaultModel } : {}),
    ...(tool.defaultEffort ? { defaultEffort: tool.defaultEffort } : {}),
  };
}

export async function getSettingsView(): Promise<ChatSettingsView> {
  const settings = readSettings();
  const local = resolveLocalConfig(settings);
  return {
    tools: await Promise.all(CHAT_TARGET_IDS.map((id) => toolView(id, settings))),
    local: {
      ...(local.config ? { baseUrl: local.config.baseUrl } : {}),
      baseUrlSource: local.baseUrlSource,
      apiKeySaved: local.apiKeySaved,
      apiKeyFromEnv: local.apiKeyFromEnv,
    },
    defaultTargets: settings.defaultTargets,
  };
}

/** 바꿀 항목을 검증해 저장한다. 실행 중인 답에는 손대지 않는다 — 다음 실행부터 새 값을 읽는다. */
export async function updateSettings(body: unknown): Promise<ChatSettingsView> {
  writeSettings(applySettingsPatch(readSettings(), body));
  resetLocalModelsCache();
  return getSettingsView();
}

/** 저장된 Local 설정으로 모델 목록을 읽어 본다. 답을 만드는 요청은 보내지 않는다. */
export async function checkLocalConnection(): Promise<ChatLocalCheckResult> {
  const { config } = resolveLocalConfig();
  if (!config) return { ok: false, error: NOT_CONFIGURED };
  const result = await fetchLocalModels(config, 6000);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, modelCount: result.ids.length, models: result.ids.slice(0, 20) };
}
