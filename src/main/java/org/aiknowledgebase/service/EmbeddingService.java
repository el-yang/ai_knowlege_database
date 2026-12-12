package org.aiknowledgebase.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.Map;

@Service
public class EmbeddingService {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingService.class);

    /**
     * nomic-embed-text 返回 768 维向量。
     */
    public static final int VECTOR_DIM = 768;

    private static final Duration EMBEDDING_CACHE_TTL = Duration.ofDays(7);

    @Value("${embedding.ollama.base-url}")
    private String baseUrl;

    @Value("${embedding.ollama.model}")
    private String model;

    private final ObjectMapper objectMapper = new ObjectMapper();
    private final StringRedisTemplate stringRedisTemplate;

    public EmbeddingService(StringRedisTemplate stringRedisTemplate) {
        this.stringRedisTemplate = stringRedisTemplate;
    }

    /**
     * 使用 Ollama 本地 Embedding 模型生成真实语义向量。
     * Redis 会缓存相同文本的向量结果。
     * <p>
     * 本方法只是 {@link #embedWithMeta(String)} 的薄封装，保留原签名以不影响既有调用点。
     */
    public double[] embed(String text) {
        return embedWithMeta(text).vector();
    }

    /**
     * 与 {@link #embed(String)} 行为完全一致，额外返回本次是否命中 Redis 缓存。
     * <p>
     * 命中与否是内部实现细节，{@code double[]} 返回值无法区分命中与回源，
     * 因此需要命中信号的调用方（上传链的向量构建统计）改用本方法，其余调用点无需改动。
     */
    public EmbeddingResult embedWithMeta(String text) {
        if (text == null || text.isBlank()) {
            // 空文本不查缓存，直接返回零向量。这是静默降级，故 cached 记为 false。
            log.debug("event=embed_skip reason=blank dim={}", VECTOR_DIM);
            return new EmbeddingResult(new double[VECTOR_DIM], false);
        }

        String normalizedText = text.trim();
        String cacheKey = buildCacheKey(sha256(normalizedText));

        double[] cached = getFromCache(cacheKey);
        if (cached != null) {
            return new EmbeddingResult(cached, true);
        }

        double[] vector = callOllamaEmbedding(normalizedText);

        saveToCache(cacheKey, vector);

        return new EmbeddingResult(vector, false);
    }

    /**
     * 一次 embed 调用的完整事实：向量 + 是否命中缓存。
     * 调用方可据此在同一次执行路径内聚合命中率与回源延迟，无需事后解析日志。
     */
    public record EmbeddingResult(double[] vector, boolean cached) {
    }

    private double[] callOllamaEmbedding(String text) {
        RestClient restClient = RestClient.builder()
                .baseUrl(baseUrl)
                .build();

        Map<String, Object> requestBody = Map.of(
                "model", model,
                "input", text
        );

        String response = restClient.post()
                .uri("/api/embed")
                .contentType(MediaType.APPLICATION_JSON)
                .body(requestBody)
                .retrieve()
                .body(String.class);

        return parseEmbedding(response);
    }

    private double[] parseEmbedding(String response) {
        try {
            JsonNode root = objectMapper.readTree(response);
            JsonNode vectorNode = root.path("embeddings").path(0);

            if (!vectorNode.isArray()) {
                throw new IllegalStateException("Ollama 未返回有效 embeddings，原始响应：" + response);
            }

            double[] vector = new double[vectorNode.size()];

            for (int i = 0; i < vectorNode.size(); i++) {
                vector[i] = vectorNode.get(i).asDouble();
            }

            if (vector.length != VECTOR_DIM) {
                throw new IllegalStateException(
                        "Embedding 维度不一致，当前模型返回 "
                                + vector.length
                                + " 维，但系统配置为 "
                                + VECTOR_DIM
                                + " 维"
                );
            }

            return vector;
        } catch (Exception e) {
            throw new RuntimeException("解析 Ollama Embedding 响应失败：" + e.getMessage(), e);
        }
    }

    private String buildCacheKey(String textHash) {
        return "embedding:" + model + ":" + textHash;
    }

    private double[] getFromCache(String cacheKey) {
        try {
            String cachedJson = stringRedisTemplate.opsForValue().get(cacheKey);

            if (cachedJson == null || cachedJson.isBlank()) {
                return null;
            }

            return objectMapper.readValue(cachedJson, double[].class);
        } catch (Exception e) {
            // 原有行为：缓存故障静默降级为「未命中」。
            // 不记录这一条，日志里只会看到一片 cached=false，无法区分「真的没缓存」和「Redis 挂了」。
            log.debug("event=embed_cache_get_error key={} errType={} msg={}",
                    cacheKey, e.getClass().getSimpleName(), e.getMessage());
            return null;
        }
    }

    private void saveToCache(String cacheKey, double[] vector) {
        try {
            String json = objectMapper.writeValueAsString(vector);
            stringRedisTemplate.opsForValue().set(cacheKey, json, EMBEDDING_CACHE_TTL);
        } catch (Exception e) {
            log.debug("event=embed_cache_put_error key={} errType={} msg={}",
                    cacheKey, e.getClass().getSimpleName(), e.getMessage());
        }
    }

    private String sha256(String text) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hash = digest.digest(text.getBytes(StandardCharsets.UTF_8));

            StringBuilder sb = new StringBuilder();

            for (byte b : hash) {
                sb.append(String.format("%02x", b));
            }

            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new RuntimeException("SHA-256 算法不可用", e);
        }
    }

    /**
     * 转成 PGVector 能识别的格式：
     * [0.1,0.2,0.3,...]
     */
    public String toVectorLiteral(double[] vector) {
        StringBuilder sb = new StringBuilder();
        sb.append("[");

        for (int i = 0; i < vector.length; i++) {
            if (i > 0) {
                sb.append(",");
            }
            sb.append(vector[i]);
        }

        sb.append("]");
        return sb.toString();
    }
}