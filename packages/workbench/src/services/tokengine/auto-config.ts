import type { ChannelModel, ModelGroup } from "@infinite-canvas/shared/channels";
import { toast } from "sonner";

import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { defaultCallScriptId, guessCapability } from "@workbench/lib/model-utils";
import { network } from "@workbench/services/network/runtime";
import { encodeGroupModel, findGroupModel, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";

const TOKENGINE_ORIGINS = new Set([
    "https://tokengine.hanyoai.com",
    "https://tokengine-t.hanyoai.com",
]);
const CHANNEL_ID = "tokengine";
const CHANNEL_NAME = "tokengine";
const GROUP_ID = "tokengine-internal";
const GROUP_NAME = "internal";
const TOKEN_PAGE_SIZE = 100;
const TEXT_SCRIPT_BY_ENDPOINT: Record<string, string> = { openai: "openai-chat-text", "openai-response": "openai-text", anthropic: "anthropic-text", gemini: "gemini-text" };
const IMAGE_SCRIPT_BY_ENDPOINT: Record<string, string> = { "image-generation": "openai-image", openai: "openai-chat-image", "openai-response": "openai-responses-image", gemini: "gemini-image" };
const VIDEO_SCRIPT_BY_ENDPOINT: Record<string, string> = { "openai-video": "openai-video", openai: "openai-video", gemini: "gemini-video" };

type TokengineCapability = "text" | "image" | "video";
type TokengineResponse<T> = { success?: boolean; data?: T };
type TokengineToken = { id: number; group?: string; status?: number; expired_time?: number; unlimited_quota?: boolean; remain_quota?: number };
type TokengineTokenPage = { items?: TokengineToken[]; total?: number; page_size?: number };
type TokengineModel = { id?: string; model_type?: number; supported_endpoint_types?: string[] };
type TokengineUser = { username?: string; display_name?: string };

async function tokengineApi<T>(path: string, init?: RequestInit): Promise<T | undefined> {
    const response = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
    if (response.status === 401) return undefined;
    if (!response.ok) throw new Error("TOKENGINE_REQUEST_FAILED");
    const payload = await response.json() as TokengineResponse<T>;
    if (!payload.success || payload.data === undefined) throw new Error("TOKENGINE_REQUEST_FAILED");
    return payload.data;
}

/** 未登录返回 undefined，没有 internal 令牌返回 null。 */
async function findInternalToken(): Promise<TokengineToken | null | undefined> {
    const now = Math.floor(Date.now() / 1000);
    for (let page = 1; ; page++) {
        const result = await tokengineApi<TokengineTokenPage>(`/api/token/?p=${page}&size=${TOKEN_PAGE_SIZE}`);
        if (!result) return undefined;
        const items = result.items ?? [];
        const token = items.find((item) =>
            item.group === "internal"
            && item.status === 1
            && (item.expired_time === -1 || (item.expired_time ?? 0) > now)
            && (item.unlimited_quota === true || (item.remain_quota ?? 0) > 0),
        );
        if (token) return token;
        const pageSize = result.page_size ?? items.length;
        if (!items.length || (typeof result.total === "number" ? page * pageSize >= result.total : pageSize < TOKEN_PAGE_SIZE)) return null;
    }
}

async function fetchTokenKey(tokenId: number) {
    const data = await tokengineApi<{ key?: string }>(`/api/token/${tokenId}/key`, { method: "POST" });
    if (data === undefined) return undefined;
    if (!data?.key) throw new Error("TOKENGINE_KEY_MISSING");
    return data.key.startsWith("sk-") ? data.key : `sk-${data.key}`;
}

async function fetchModels(apiKey: string, baseUrl: string) {
    const response = await fetch(network.url(`${baseUrl}/v1/models`), { headers: { Authorization: `Bearer ${apiKey}` }, cache: "no-store" });
    if (!response.ok) throw new Error("TOKENGINE_MODELS_FAILED");
    const payload = await response.json() as { data?: TokengineModel[] };
    if (!Array.isArray(payload.data)) throw new Error("TOKENGINE_MODELS_FAILED");
    return payload.data;
}

function scriptIdOf(name: string, capability: TokengineCapability, endpoints: string[] = []) {
    const scripts = capability === "text" ? TEXT_SCRIPT_BY_ENDPOINT : capability === "image" ? IMAGE_SCRIPT_BY_ENDPOINT : VIDEO_SCRIPT_BY_ENDPOINT;
    for (const endpoint of endpoints) {
        const scriptId = scripts[endpoint];
        if (scriptId) return scriptId;
    }
    return defaultCallScriptId(name, capability);
}

function tokengineModels(models: TokengineModel[]): ChannelModel[] {
    return models.flatMap(({ id, model_type, supported_endpoint_types }) => {
        if (!id) return [];
        const capability = model_type === 1 ? "text" : model_type === 2 ? "image" : model_type === 3 ? "video" : !model_type ? guessCapability(id) : undefined;
        if (!capability || capability === "audio") return [];
        return [{ name: id, capability, scriptId: scriptIdOf(id, capability, supported_endpoint_types) }];
    });
}

let userNamePromise: Promise<string | undefined> | undefined;

/** 读取 Tokengine 当前登录账号的名称，仅在与 Tokengine 同源时可用；未登录或失败返回 undefined。 */
export function loadTokengineUserName() {
    userNamePromise ??= (async () => {
        if (!TOKENGINE_ORIGINS.has(location.origin)) return undefined;
        try {
            const user = await tokengineApi<TokengineUser>("/api/user/self");
            return user?.display_name?.trim() || user?.username?.trim() || undefined;
        } catch {
            return undefined;
        }
    })();
    return userNamePromise;
}

/**
 * 打开 /studio/ 时，用 Tokengine 当前登录账号的 internal 令牌自动配置渠道。
 * 只更新 id 为 tokengine 的托管渠道，其他渠道和分组保持不变。
 */
export async function syncTokengineModels() {
    const tokengineBaseUrl = location.origin;
    if (!TOKENGINE_ORIGINS.has(tokengineBaseUrl)) return;
    const tokengineTokenUrl = `${tokengineBaseUrl}/console/token`;
    try {
        const token = await findInternalToken();
        if (token === undefined) return;
        if (token === null) {
            toast.warning("目前暂无 Key，请前往 Tokengine 创建令牌", {
                ...workbenchMessageOptions.warning,
                duration: 8000,
                action: { label: "创建令牌", onClick: () => window.open(tokengineTokenUrl, "_blank", "noopener,noreferrer") },
            });
            return;
        }
        const apiKey = await fetchTokenKey(token.id);
        if (apiKey === undefined) return;

        const draftGroup: ModelGroup = { id: GROUP_ID, name: GROUP_NAME, apiKey, hasApiKey: true, models: [] };
        const models = tokengineModels(await fetchModels(apiKey, tokengineBaseUrl));
        const managedGroup: ModelGroup = { ...draftGroup, models };

        const before = useConfigStore.getState().config;
        const current = before.channels;
        const existing = current.find((channel) => channel.id === CHANNEL_ID);
        const channel = existing
            ? { ...existing, name: CHANNEL_NAME, baseUrl: tokengineBaseUrl, groups: existing.groups.some((group) => group.id === GROUP_ID) ? existing.groups.map((group) => group.id === GROUP_ID ? managedGroup : group) : [...existing.groups, managedGroup] }
            : { id: CHANNEL_ID, name: CHANNEL_NAME, baseUrl: tokengineBaseUrl, groups: [managedGroup] };
        const nextChannels = existing ? current.map((item) => item.id === CHANNEL_ID ? channel : item) : [...current, channel];
        await updateChannels(nextChannels);

        const after = useConfigStore.getState().config;
        const fields: Record<TokengineCapability, "textModel" | "imageModel" | "videoModel"> = { text: "textModel", image: "imageModel", video: "videoModel" };
        for (const capability of Object.keys(fields) as TokengineCapability[]) {
            const field = fields[capability];
            const model = models.find((item) => item.capability === capability);
            const hadSelection = Boolean(before[field]);
            const currentIsValid = findGroupModel(after, after[field])?.model?.capability === capability;
            if (model && (!hadSelection || !currentIsValid)) useConfigStore.getState().updateConfig(field, encodeGroupModel(GROUP_ID, model.name));
        }
    } catch (error) {
        console.warn("[tokengine] auto configuration failed", error instanceof Error ? error.message : error);
        toast.error("Tokengine 模型自动配置失败，请稍后重试", workbenchMessageOptions.error);
    }
}
