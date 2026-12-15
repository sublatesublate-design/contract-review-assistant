import crypto from 'crypto';
import OpenAI from 'openai';
import type { AIProvider, ChatMessageParam, AIStreamCallbacks, AIToolDefinition, ToolCallHandler } from '../types';
import { resolveThinkingOptions, type ThinkingConfig } from '../thinking';

function summarizeUsage(usage: OpenAI.CompletionUsage | null | undefined) {
    return {
        usageAvailable: usage != null,
        promptTokens: usage?.prompt_tokens ?? null,
        completionTokens: usage?.completion_tokens ?? null,
        totalTokens: usage?.total_tokens ?? null,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
    };
}

const OPENCODE_USER_AGENT = 'contract-review-assistant/3.0.0';

function isOpenCodeEndpoint(baseURL: string): boolean {
    try {
        const hostname = new URL(baseURL).hostname.toLowerCase();
        return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai');
    } catch {
        return false;
    }
}

export function buildOpenAIProviderHeaders(
    baseURL: string,
    sessionId?: string
): Record<string, string> | undefined {
    if (!isOpenCodeEndpoint(baseURL)) {
        return undefined;
    }
    return {
        'User-Agent': OPENCODE_USER_AGENT,
        'x-opencode-session': sessionId?.trim() || crypto.randomUUID(),
    };
}

export class OpenAIProvider implements AIProvider {
    readonly name = 'openai';
    readonly model: string;
    private client: OpenAI;
    private baseURL: string;
    private tokenOptions: { max_completion_tokens: number } | { max_tokens: number };
    private thinkingOptions: Record<string, unknown>;

    constructor(apiKey: string, model = 'gpt-6-astra', baseURL?: string, thinking?: ThinkingConfig) {
        this.model = model;
        this.thinkingOptions = resolveThinkingOptions('openai', model, thinking);
        const largeOutputModels = ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed', 'mimo-v2.5-pro', 'mimo-v2.5'];
        const completionTokens = largeOutputModels.includes(model) || /^(gpt-(?:5|6)(?:[.-]|$)|o[134](?:-|$)|MiniMax-M3(?:[.-]|$))/.test(model);
        let maxTokens = 65536;
        if (model === 'gpt-4o-2024-05-13') maxTokens = 4096;
        else if (model.startsWith('gpt-4o')) maxTokens = 16384;
        else if (model.startsWith('gpt-4.1')) maxTokens = 32768;
        else if (/^gpt-4(?:-|$)/.test(model)) maxTokens = /turbo|1106|0125/.test(model) ? 4096 : 8192;
        else if (/^gpt-3\.5-turbo(?:-|$)/.test(model)) maxTokens = 4096;
        this.tokenOptions = completionTokens
            ? { max_completion_tokens: maxTokens }
            : { max_tokens: maxTokens };
        // 使用原样传入的 baseURL，不要强制追加 /v1，但移除末尾可能的斜杠以防拼接出错
        this.baseURL = baseURL ? baseURL.replace(/\/$/, '') : 'https://api.openai.com/v1';
        const defaultHeaders = buildOpenAIProviderHeaders(this.baseURL);
        console.log(`[OpenAIProvider] 初始化: model=${model}`);
        this.client = new OpenAI({
            apiKey,
            baseURL: this.baseURL,
            ...(defaultHeaders ? { defaultHeaders } : {}),
        });
    }

    async chat(messages: ChatMessageParam[], systemPrompt?: string): Promise<string> {
        if (this.thinkingOptions['enable_thinking'] === true) {
            let content = '';
            let failure: string | undefined;
            await this.chatStream(messages, {
                onDelta: (delta) => { content += delta; },
                onDone: () => {},
                onError: (error) => { failure = error; },
            }, systemPrompt);
            if (failure) throw new Error(failure);
            return content;
        }
        const allMessages: OpenAI.ChatCompletionMessageParam[] = [];
        if (systemPrompt) {
            allMessages.push({ role: 'system', content: systemPrompt });
        }
        allMessages.push(
            ...messages.map((m) => ({ role: m.role, content: m.content } as OpenAI.ChatCompletionMessageParam))
        );

        const requestId = crypto.randomUUID();
        const startedAt = Date.now();
        console.log(`[OpenAIChat:${requestId}] 开始调用`, {
            at: new Date().toISOString(), model: this.model, ...this.tokenOptions, thinkingOptions: this.thinkingOptions,
        });
        const response = await this.client.chat.completions.create({
            model: this.model,
            messages: allMessages,
            ...this.tokenOptions,
            ...this.thinkingOptions,
        });
        console.log(`[OpenAIChat:${requestId}] 调用完成`, {
            at: new Date().toISOString(), model: this.model,
            elapsedMs: Date.now() - startedAt,
            ...this.tokenOptions,
            finishReason: response.choices[0]?.finish_reason ?? null,
            ...summarizeUsage(response.usage),
        });
        return response.choices[0]?.message.content ?? '';
    }

    async chatStream(
        messages: ChatMessageParam[],
        callbacks: AIStreamCallbacks,
        systemPrompt?: string,
        tools?: AIToolDefinition[],
        onToolCall?: ToolCallHandler
    ): Promise<void> {
        const streamId = crypto.randomUUID();
        const startedAt = Date.now();
        let chunkCount = 0;
        let textChars = 0;
        let reasoningChars = 0;
        let roundNumber = 0;
        let finishReason: string | null = null;
        let usage: OpenAI.CompletionUsage | null | undefined;
        const logStream = (event: string) => console.log(`[OpenAIStream:${streamId}] ${event}`, {
            at: new Date().toISOString(),
            model: this.model,
            elapsedMs: Date.now() - startedAt,
            round: roundNumber, chunkCount, textChars, reasoningChars, finishReason,
            ...this.tokenOptions,
            ...summarizeUsage(usage),
            thinkingOptions: this.thinkingOptions,
        });
        logStream('开始流式调用');
        try {
            // 转为 OpenAI tools 格式
            const openaiTools = tools?.length ? tools.map((t) => ({
                type: 'function' as const,
                function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema,
                },
            })) : undefined;

            // 构建消息列表
            const allMessages: OpenAI.ChatCompletionMessageParam[] = [];
            if (systemPrompt) {
                allMessages.push({ role: 'system', content: systemPrompt });
            }
            allMessages.push(
                ...messages.map((m) => ({ role: m.role, content: m.content } as OpenAI.ChatCompletionMessageParam))
            );

            // Tool-use 循环：最多 10 轮
            for (let round = 0; round < 10; round++) {
                roundNumber = round + 1;
                finishReason = null;
                usage = null;
                logStream('发送本轮请求');
                const stream = await this.client.chat.completions.create({
                    model: this.model,
                    messages: allMessages,
                    ...this.tokenOptions,
                    ...this.thinkingOptions,
                    stream: true,
                    stream_options: { include_usage: true },
                    ...(openaiTools ? { tools: openaiTools } : {}),
                });
                logStream('已取得上游流');

                let hasToolCalls = false;
                const toolCalls: Map<number, { id: string; name: string; arguments: string }> = new Map();
                let roundContent = '';
                let roundReasoning = '';

                for await (const chunk of stream) {
                    chunkCount++;
                    if (chunkCount === 1) logStream('收到首个数据包');
                    if (chunk.usage != null) usage = chunk.usage;
                    const choice = chunk.choices[0];
                    if (!choice) continue;

                    if (choice.finish_reason) finishReason = choice.finish_reason;
                    const extraDelta = choice.delta as unknown as Record<string, unknown> | undefined;
                    const reasoning = extraDelta?.['reasoning_content'];
                    if (typeof reasoning === 'string') {
                        reasoningChars += reasoning.length;
                        roundReasoning += reasoning;
                    }

                    // 文本 delta
                    const delta = choice.delta?.content;
                    if (delta) {
                        if (textChars === 0) logStream('收到首段正文');
                        textChars += delta.length;
                        roundContent += delta;
                        callbacks.onDelta(delta);
                    }

                    // Tool call delta
                    if (choice.delta?.tool_calls) {
                        hasToolCalls = true;
                        for (const tc of choice.delta.tool_calls) {
                            const existing = toolCalls.get(tc.index);
                            if (existing) {
                                existing.arguments += tc.function?.arguments || '';
                            } else {
                                toolCalls.set(tc.index, {
                                    id: tc.id || '',
                                    name: tc.function?.name || '',
                                    arguments: tc.function?.arguments || '',
                                });
                            }
                        }
                    }
                }
                logStream('本轮流结束');

                // 如果没有工具调用，结束循环
                if (!hasToolCalls || toolCalls.size === 0 || !onToolCall) {
                    break;
                }

                console.log(`[OpenAI] 第 ${round + 1} 轮工具调用，共 ${toolCalls.size} 个工具`);

                // 构建 assistant 的 tool_calls 消息
                const toolCallsArray = Array.from(toolCalls.values());
                const assistantMessage: OpenAI.ChatCompletionAssistantMessageParam = {
                    role: 'assistant',
                    content: roundContent || null,
                    tool_calls: toolCallsArray.map((tc) => ({
                        id: tc.id,
                        type: 'function' as const,
                        function: { name: tc.name, arguments: tc.arguments },
                    })),
                };
                if (roundReasoning) {
                    (assistantMessage as unknown as Record<string, unknown>)['reasoning_content'] = roundReasoning;
                }
                allMessages.push(assistantMessage);

                // 执行工具调用并追加结果
                for (const tc of toolCallsArray) {
                    let parsedArgs: Record<string, unknown> = {};
                    try {
                        parsedArgs = JSON.parse(tc.arguments) as Record<string, unknown>;
                    } catch {
                        // 忽略解析错误
                    }

                    const result = await onToolCall(tc.name, parsedArgs);
                    allMessages.push({
                        role: 'tool',
                        tool_call_id: tc.id,
                        content: result.content,
                    });
                }
            }

            logStream('流式调用完成');
            callbacks.onDone();
        } catch (err) {
            logStream('流式调用失败');
            // 提取 OpenAI SDK APIError 的完整信息
            if (err instanceof OpenAI.APIError) {
                const detail = `[HTTP ${err.status}] ${err.message}`;
                console.error(`[OpenAIStream:${streamId}] API错误`, {
                    status: err.status ?? null,
                    errorName: err.name,
                });
                callbacks.onError(detail);
            } else {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`[OpenAIStream:${streamId}] 非API错误`, {
                    errorName: err instanceof Error ? err.name : typeof err,
                });
                callbacks.onError(msg);
            }
        }
    }
}
