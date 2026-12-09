package org.aiknowledgebase.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/**
 * 大模型客户端，同时支持两种 OpenAI 兼容的 Chat Completions 服务：
 *
 * <ul>
 *   <li><b>teleai</b>：天翼 AI 开放平台，POST https://api-maas.teleai.com.cn/v1/chat/completions</li>
 *   <li><b>openrouter</b>：POST https://openrouter.ai/api/v1/chat/completions</li>
 * </ul>
 *
 * 两个平台协议一致（Bearer 鉴权、SSE 逐行 data:），差异集中在默认参数：
 * TeleAI 用 max_completion_tokens（max_tokens 已弃用）、可通过
 * chat_template_kwargs.enable_thinking 关闭深度思考，且不接受 OpenRouter 的
 * HTTP-Referer / X-Title 头。这些差异由 provider 配置统一处理。
 */
@Service
public class LlmService {

    private static final Logger log = LoggerFactory.getLogger(LlmService.class);

    private static final String SYSTEM_PROMPT =
            "你是一个严谨的中文知识库问答助手。请直接给出最终答案，不要输出思考过程。";

    private static final String PROVIDER_TELAI = "teleai";
    private static final String PROVIDER_OPENROUTER = "openrouter";

    private final RestClient restClient;
    private final ObjectMapper objectMapper = new ObjectMapper();

    /** 配置标识，用于日志与错误提示 */
    private final String providerId;
    private final String providerName;
    /** 缺失 Key 时应提示的环境变量名 */
    private final String apiKeyEnvName;

    private final String apiKey;
    private final String model;
    private final String chatCompletionsUrl;

    private final double temperature;
    private final int maxTokens;
    /** TeleAI 使用 max_completion_tokens，OpenRouter 沿用 max_tokens */
    private final String maxTokensField;
    /** 仅 TeleAI 生效：关闭深度思考，避免思考 token 挤占输出且拖慢首字 */
    private final boolean disableThinking;

    public LlmService(
            @Value("${llm.provider:}") String provider,
            @Value("${llm.temperature:0.2}") double temperature,
            @Value("${llm.max-tokens:800}") int maxTokens,
            @Value("${llm.disable-thinking:true}") boolean disableThinking,
            @Value("${llm.teleai.api-key:}") String teleaiApiKey,
            @Value("${llm.teleai.base-url:https://api-maas.teleai.com.cn/v1}") String teleaiBaseUrl,
            @Value("${llm.teleai.model:Xing4.1-Preview}") String teleaiModel,
            @Value("${llm.openrouter.api-key:}") String openrouterApiKey,
            @Value("${llm.openrouter.base-url:https://openrouter.ai/api/v1}") String openrouterBaseUrl,
            @Value("${llm.openrouter.model:}") String openrouterModel) {

        boolean useTeleai = resolveProvider(provider, teleaiApiKey, openrouterApiKey);

        if (useTeleai) {
            this.providerId = PROVIDER_TELAI;
            this.providerName = "TeleAI 星辰";
            this.apiKeyEnvName = "TELAI_API_KEY";
            this.apiKey = trim(teleaiApiKey);
            this.model = trim(teleaiModel);
            this.chatCompletionsUrl = buildChatCompletionsUrl(teleaiBaseUrl);
            this.maxTokensField = "max_completion_tokens";
            this.disableThinking = disableThinking;
        } else {
            this.providerId = PROVIDER_OPENROUTER;
            this.providerName = "OpenRouter";
            this.apiKeyEnvName = "OPENROUTER_API_KEY";
            this.apiKey = trim(openrouterApiKey);
            this.model = trim(openrouterModel);
            this.chatCompletionsUrl = buildChatCompletionsUrl(openrouterBaseUrl);
            this.maxTokensField = "max_tokens";
            // OpenRouter 不认识 enable_thinking，传了反而可能被上游拒绝
            this.disableThinking = false;
        }

        this.temperature = temperature;
        this.maxTokens = maxTokens;

        // 非流式 chat() 兜底超时：相关性判断等前置调用若上游卡死，
        // 不能让请求无限挂起。30s 足够覆盖正常推理，5 分钟长等只会拖垮线程池
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(Duration.ofSeconds(10));
        factory.setReadTimeout(Duration.ofSeconds(30));
        this.restClient = RestClient.builder()
                .requestFactory(factory)
                .build();

        log.info("LLM provider={}, model={}, endpoint={}, apiKey={}, thinking={}",
                providerId, model, chatCompletionsUrl, describeKey(apiKey),
                this.disableThinking ? "off" : "on/unsupported");
    }

    /**
     * 普通非流式调用。
     */
    public String chat(String prompt) {
        if (notConfigured()) {
            return missingKeyMessage();
        }

        try {
            String response = restClient.post()
                    .uri(URI.create(chatCompletionsUrl))
                    .contentType(MediaType.APPLICATION_JSON)
                    .headers(headers -> applyHeaders(headers::set))
                    .body(buildRequestBody(prompt, false))
                    .retrieve()
                    .body(String.class);

            return parseAnswer(response);

        } catch (HttpClientErrorException.TooManyRequests e) {
            return "大模型调用过于频繁（HTTP 429），请稍后再试。";

        } catch (HttpClientErrorException e) {
            return "调用大模型失败，状态码："
                    + e.getStatusCode()
                    + "，响应："
                    + safePreview(e.getResponseBodyAsString(), 300);

        } catch (ResourceAccessException e) {
            return "调用大模型失败，可能是网络超时或无法访问 " + providerName + "，请稍后重试。";

        } catch (Exception e) {
            return "调用大模型时发生未知错误：" + e.getMessage();
        }
    }

    /**
     * 流式调用。
     *
     * @param prompt  发送给大模型的 Prompt
     * @param onDelta 每生成一小段内容就回调一次
     * @return 完整回答，用于保存到数据库
     */
    public String streamChat(String prompt, Consumer<String> onDelta) {
        if (notConfigured()) {
            String msg = missingKeyMessage();
            onDelta.accept(msg);
            return msg;
        }

        try {
            String json = objectMapper.writeValueAsString(buildRequestBody(prompt, true));

            // 部分上游节点会用 HTTP/2 RST_STREAM 重置 SSE 流，HTTP/1.1 兼容性更好。
            HttpClient client = HttpClient.newBuilder()
                    .version(HttpClient.Version.HTTP_1_1)
                    .connectTimeout(Duration.ofSeconds(20))
                    .build();

            HttpRequest.Builder builder = HttpRequest.newBuilder()
                    .uri(URI.create(chatCompletionsUrl))
                    .header("Content-Type", "application/json")
                    // 流式生成最坏情况上限：原本 5min 免费端点偶发长尾会拖垮下游线程；
                    // 收紧到 60s，超时仍会写一条 error 事件并返回，不丢客户端连接
                    .timeout(Duration.ofSeconds(60));

            applyHeaders(builder::header);

            HttpRequest request = builder
                    .POST(HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<java.io.InputStream> response = client.send(
                    request,
                    HttpResponse.BodyHandlers.ofInputStream()
            );

            if (response.statusCode() == 429) {
                String msg = "大模型调用过于频繁（HTTP 429），请稍后再试。";
                onDelta.accept(msg);
                return msg;
            }

            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                String error = new String(response.body().readAllBytes(), StandardCharsets.UTF_8);
                String msg = "调用大模型失败，状态码："
                        + response.statusCode()
                        + "，响应："
                        + safePreview(error, 300);
                onDelta.accept(msg);
                return msg;
            }

            StringBuilder fullAnswer = new StringBuilder();

            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {

                String line;

                while ((line = reader.readLine()) != null) {
                    line = line.trim();

                    if (line.isBlank() || !line.startsWith("data:")) {
                        continue;
                    }

                    String data = line.substring("data:".length()).trim();

                    if ("[DONE]".equals(data)) {
                        break;
                    }

                    try {
                        JsonNode root = objectMapper.readTree(data);

                        // TeleAI / OpenRouter 出错时也会以 data: 下发错误体
                        JsonNode errorNode = root.path("error");
                        if (!errorNode.isMissingNode() && !errorNode.isNull()) {
                            String msg = "大模型返回错误：" + errorNode.path("message").asText(errorNode.toString());
                            onDelta.accept(msg);
                            return msg;
                        }

                        JsonNode deltaNode = root.path("choices").path(0).path("delta");
                        String content = deltaNode.path("content").asText("");

                        if (!content.isEmpty()) {
                            fullAnswer.append(content);
                            onDelta.accept(content);
                        }

                    } catch (Exception ignored) {
                    }
                }
            }

            if (fullAnswer.length() == 0) {
                String msg = "模型未返回有效回答，请稍后重试。";
                onDelta.accept(msg);
                return msg;
            }

            return fullAnswer.toString();

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();

            String msg = "流式请求被中断，通常是请求超时、浏览器刷新、页面关闭，或者后端流式任务被提前取消。请稍后重试。";
            onDelta.accept(msg);
            return msg;

        } catch (Exception e) {
            String msg = "流式调用大模型失败：" + e.getClass().getName()
                    + (e.getMessage() == null ? "" : "：" + e.getMessage());
            onDelta.accept(msg);
            return msg;
        }
    }

    /** 请求体：两个平台共用的部分在这里拼装，差异项由字段决定 */
    private Map<String, Object> buildRequestBody(String prompt, boolean stream) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", model);
        body.put("messages", List.of(
                Map.of("role", "system", "content", SYSTEM_PROMPT),
                Map.of("role", "user", "content", prompt)
        ));
        body.put("temperature", temperature);
        body.put(maxTokensField, maxTokens);

        if (stream) {
            body.put("stream", true);
        }

        if (disableThinking) {
            body.put("chat_template_kwargs", Map.of("enable_thinking", false));
        }

        return body;
    }

    private void applyHeaders(java.util.function.BiConsumer<String, String> setter) {
        setter.accept("Authorization", "Bearer " + apiKey);

        // OpenRouter 用于排行榜归因；TeleAI 无此约定，不发送
        if (PROVIDER_OPENROUTER.equals(providerId)) {
            setter.accept("HTTP-Referer", "http://localhost:8080");
            setter.accept("X-Title", "AI Knowledge Base");
        }
    }

    private String parseAnswer(String response) {
        try {
            JsonNode root = objectMapper.readTree(response);

            JsonNode messageNode = root.path("choices").path(0).path("message");

            String content = messageNode.path("content").asText("");

            if (!content.isBlank()) {
                return content.trim();
            }

            // 思考内容字段名两家不同：TeleAI 是 reasoning_content，OpenRouter 是 reasoning
            for (String field : List.of("reasoning_content", "reasoning")) {
                String reasoning = messageNode.path(field).asText("");
                if (!reasoning.isBlank()) {
                    return reasoning.trim();
                }
            }

            return "模型未返回有效回答，请稍后重试或更换模型。";

        } catch (Exception e) {
            return "解析大模型响应失败："
                    + e.getMessage()
                    + "；原始响应："
                    + safePreview(response, 300);
        }
    }

    private boolean notConfigured() {
        return apiKey == null || apiKey.isBlank();
    }

    private String missingKeyMessage() {
        return "未配置 " + apiKeyEnvName + " 环境变量，无法调用大模型（当前 provider=" + providerId + "）。";
    }

    /**
     * provider 显式配置优先；留空时按已配置的 Key 自动选择，TeleAI 优先。
     */
    private static boolean resolveProvider(String provider, String teleaiKey, String openrouterKey) {
        String explicit = trim(provider).toLowerCase();

        if (PROVIDER_TELAI.equals(explicit)) {
            return true;
        }

        if (PROVIDER_OPENROUTER.equals(explicit)) {
            return false;
        }

        if (!explicit.isEmpty()) {
            log.warn("未知的 llm.provider='{}'，按已配置的 API Key 自动选择", provider);
        }

        boolean hasTeleai = !trim(teleaiKey).isBlank();
        boolean hasOpenrouter = !trim(openrouterKey).isBlank();

        // 两者都配置时优先 TeleAI；都没配置时也落在 TeleAI，报错信息更贴近当前需求
        return hasTeleai || !hasOpenrouter;
    }

    private static String buildChatCompletionsUrl(String baseUrl) {
        String cleanBaseUrl = trim(baseUrl);

        while (cleanBaseUrl.endsWith("/")) {
            cleanBaseUrl = cleanBaseUrl.substring(0, cleanBaseUrl.length() - 1);
        }

        return cleanBaseUrl + "/chat/completions";
    }

    /** 日志里只描述 Key 状态，绝不打印明文 */
    private static String describeKey(String key) {
        if (key == null || key.isBlank()) {
            return "missing";
        }

        if (key.startsWith("replace-with") || key.startsWith("your-")) {
            return "placeholder, not replaced";
        }

        return "configured (" + key.length() + " chars)";
    }

    private static String trim(String text) {
        return text == null ? "" : text.trim();
    }

    private String safePreview(String text, int maxLength) {
        if (text == null) {
            return "";
        }

        String cleaned = text.replace("\n", " ").replace("\r", " ").trim();

        if (cleaned.length() <= maxLength) {
            return cleaned;
        }

        return cleaned.substring(0, maxLength);
    }
}
