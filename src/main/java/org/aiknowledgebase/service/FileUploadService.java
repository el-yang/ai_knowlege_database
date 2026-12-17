package org.aiknowledgebase.service;

import org.aiknowledgebase.dto.UploadedFileResponse;
import org.aiknowledgebase.entity.UploadedFileChunk;
import org.aiknowledgebase.entity.UploadedFileInfo;
import org.aiknowledgebase.repository.UploadedFileChunkRepository;
import org.aiknowledgebase.repository.UploadedFileInfoRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.util.StopWatch;
import org.springframework.web.multipart.MultipartFile;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

@Service
public class FileUploadService {

    private static final Logger log = LoggerFactory.getLogger(FileUploadService.class);

    /* 六段计时任务名，供 StopWatch 与日志字段复用，避免字符串散落 */
    private static final String STAGE_SAVE_INFO = "saveInfo";
    private static final String STAGE_EXTRACT = "extract";
    private static final String STAGE_SPLIT = "split";
    private static final String STAGE_SAVE_CHUNKS = "saveChunks";
    private static final String STAGE_INIT_COLUMN = "initColumn";
    private static final String STAGE_EMBEDDING = "embedding";

    @Value("${upload.chunk-size:800}")
    private int chunkSize;

    @Value("${upload.chunk-overlap:100}")
    private int chunkOverlap;

    private final FileTextExtractorService fileTextExtractorService;
    private final UploadedFileInfoRepository uploadedFileInfoRepository;
    private final UploadedFileChunkRepository uploadedFileChunkRepository;
    private final EmbeddingService embeddingService;
    private final JdbcTemplate jdbcTemplate;
    private final TransactionTemplate transactionTemplate;

    public FileUploadService(FileTextExtractorService fileTextExtractorService,
                             UploadedFileInfoRepository uploadedFileInfoRepository,
                             UploadedFileChunkRepository uploadedFileChunkRepository,
                             EmbeddingService embeddingService,
                             JdbcTemplate jdbcTemplate,
                             TransactionTemplate transactionTemplate) {
        this.fileTextExtractorService = fileTextExtractorService;
        this.uploadedFileInfoRepository = uploadedFileInfoRepository;
        this.uploadedFileChunkRepository = uploadedFileChunkRepository;
        this.embeddingService = embeddingService;
        this.jdbcTemplate = jdbcTemplate;
        this.transactionTemplate = transactionTemplate;
    }

    public UploadedFileResponse upload(Long userId, Long knowledgeBaseId, MultipartFile file) {
        if (file == null || file.isEmpty()) {
            throw new IllegalArgumentException("上传文件不能为空");
        }

        String filename = file.getOriginalFilename();
        String fileType = fileTextExtractorService.getFileType(filename);

        UploadedFileInfo fileInfo = new UploadedFileInfo();
        fileInfo.setUserId(userId);
        fileInfo.setKnowledgeBaseId(knowledgeBaseId);
        fileInfo.setOriginalFilename(filename);
        fileInfo.setFileType(fileType);
        fileInfo.setFileSize(file.getSize());
        fileInfo.setStatus("PROCESSING");

        StopWatch stopWatch = new StopWatch("upload");
        // 墙钟起点：失败路径要包含「已启动但未 stop 的那一段」，StopWatch 的累计值不覆盖它
        long startNanos = System.nanoTime();

        UploadedFileInfo savedFile = null;
        List<String> chunks;
        EmbeddingStats embeddingStats;

        try {
            stopWatch.start(STAGE_SAVE_INFO);
            // T1：PROCESSING 记录单独提交，后续失败时它是已提交、无行锁的一行
            savedFile = transactionTemplate.execute(
                    status -> uploadedFileInfoRepository.save(fileInfo));
            stopWatch.stop();

            stopWatch.start(STAGE_EXTRACT);
            // extract 段 = 文本抽取 + normalizeText。
            // normalizeText 是三次整串替换，单独占一段会让六段口径失真，故并入抽取阶段。
            String text = normalizeText(fileTextExtractorService.extractText(file));

            if (text.isBlank()) {
                throw new IllegalArgumentException("文件中未解析到有效文本内容");
            }
            stopWatch.stop();

            stopWatch.start(STAGE_SPLIT);
            chunks = splitText(text);
            stopWatch.stop();

            stopWatch.start(STAGE_SAVE_CHUNKS);
            final Long uploadedFileId = savedFile.getId();
            // T2：只包住 chunk 写入；解析、embedding 等外部调用留在事务外
            transactionTemplate.executeWithoutResult(status -> {
                for (int i = 0; i < chunks.size(); i++) {
                    UploadedFileChunk chunk = new UploadedFileChunk();
                    chunk.setUploadedFileId(uploadedFileId);
                    chunk.setKnowledgeBaseId(knowledgeBaseId);
                    chunk.setChunkIndex(i);
                    chunk.setContent(chunks.get(i));

                    uploadedFileChunkRepository.save(chunk);
                }
            });
            stopWatch.stop();

            stopWatch.start(STAGE_INIT_COLUMN);
            initUploadedChunkVectorColumn();
            stopWatch.stop();

            stopWatch.start(STAGE_EMBEDDING);
            embeddingStats = buildEmbeddingsForFile(savedFile.getId());
            stopWatch.stop();

            final UploadedFileInfo fileToMarkSuccess = savedFile;
            transactionTemplate.executeWithoutResult(status -> {
                fileToMarkSuccess.setStatus("SUCCESS");
                uploadedFileInfoRepository.save(fileToMarkSuccess);
            });

            // 一行 KV 汇总：可直接 grep "event=upload_done"，也可被日志采集按 = 解析。
            // 不含文档内容，只有长度与计数。
            log.info("event=upload_done fileId={} type={} size={} chunks={} totalMs={} "
                            + "saveInfoMs={} extractMs={} splitMs={} saveChunksMs={} initColumnMs={} embeddingMs={} "
                            + "embedCalls={} cacheHits={} embedMs={} missEmbedMs={} dbUpdateMs={} avgEmbedMs={} avgMissMs={}",
                    savedFile.getId(),
                    fileType,
                    file.getSize(),
                    chunks.size(),
                    stopWatch.getTotalTimeMillis(),
                    phaseMs(stopWatch, STAGE_SAVE_INFO),
                    phaseMs(stopWatch, STAGE_EXTRACT),
                    phaseMs(stopWatch, STAGE_SPLIT),
                    phaseMs(stopWatch, STAGE_SAVE_CHUNKS),
                    phaseMs(stopWatch, STAGE_INIT_COLUMN),
                    phaseMs(stopWatch, STAGE_EMBEDDING),
                    embeddingStats.calls(),
                    embeddingStats.cacheHits(),
                    embeddingStats.embedMs(),
                    embeddingStats.missEmbedMs(),
                    embeddingStats.dbUpdateMs(),
                    avgEmbedMs(embeddingStats),
                    avgMissMs(embeddingStats));

            return new UploadedFileResponse(
                    savedFile.getId(),
                    filename,
                    fileType,
                    chunks.size(),
                    "SUCCESS",
                    "文件上传、解析、切分和向量化完成"
            );

        } catch (Exception e) {
            // stage 取「当前正在跑的那一段」；若失败点在某段 stop() 之后，回落到最近启动的一段，
            // 否则最终回写失败这类场景会被误报成 preSave。
            log.error("event=upload_failed stage={} fileId={} elapsedMs={} errType={} msg={}",
                    stageOf(stopWatch),
                    savedFile != null ? savedFile.getId() : -1L,
                    (System.nanoTime() - startNanos) / 1_000_000,
                    e.getClass().getSimpleName(),
                    e.getMessage(),
                    e);

            // 说明：savedFile 为 null 只可能是 saveInfo 段自身失败，此时无实体可回写。
            if (savedFile != null) {
                // T4：独立短事务提交 FAILED，不会随外层异常一起回滚
                final UploadedFileInfo failedFile = savedFile;
                final String errorMessage = e.getMessage();
                transactionTemplate.executeWithoutResult(status -> {
                    failedFile.setStatus("FAILED");
                    failedFile.setErrorMessage(errorMessage);
                    uploadedFileInfoRepository.save(failedFile);
                });
            }

            throw e;
        }
    }

    /**
     * 当前阶段名。优先 currentTaskName()；不在任务内时回落到最近一次 start 的任务名。
     */
    private static String stageOf(StopWatch stopWatch) {
        String running = stopWatch.currentTaskName();
        if (running != null) {
            return running;
        }

        String lastStarted = stopWatch.getLastTaskName();
        return lastStarted != null ? lastStarted : "preSave";
    }

    /**
     * 按任务名取该段耗时（毫秒）。六段任务名唯一，直接线性查找即可。
     */
    private static long phaseMs(StopWatch stopWatch, String taskName) {
        for (StopWatch.TaskInfo taskInfo : stopWatch.getTaskInfo()) {
            if (taskName.equals(taskInfo.getTaskName())) {
                return taskInfo.getTimeMillis();
            }
        }

        return 0L;
    }

    /**
     * 单次 embed 调用平均耗时（全部调用，含命中）。
     */
    private static String avgEmbedMs(EmbeddingStats stats) {
        if (stats.calls() == 0) {
            return "0.00";
        }

        return String.format(Locale.ROOT, "%.2f", (double) stats.embedMs() / stats.calls());
    }

    /**
     * 仅「未命中、真正调用 Ollama」的调用平均耗时。这才是模型延迟基线；
     * avgEmbedMs 是命中与回源的混合值，命中率高时会明显偏低。
     */
    private static String avgMissMs(EmbeddingStats stats) {
        int missCalls = stats.calls() - stats.cacheHits();
        if (missCalls <= 0) {
            return "0.00";
        }

        return String.format(Locale.ROOT, "%.2f", (double) stats.missEmbedMs() / missCalls);
    }

    private String normalizeText(String text) {
        if (text == null) {
            return "";
        }

        return text
                .replace("\r\n", "\n")
                .replace("\r", "\n")
                .replaceAll("[ \\t]+", " ")
                .trim();
    }

    private List<String> splitText(String text) {
        List<String> chunks = new ArrayList<>();

        if (text.length() <= chunkSize) {
            chunks.add(text);
            return chunks;
        }

        int start = 0;

        while (start < text.length()) {
            int end = Math.min(start + chunkSize, text.length());
            String chunk = text.substring(start, end).trim();

            if (!chunk.isBlank()) {
                chunks.add(chunk);
            }

            if (end >= text.length()) {
                break;
            }

            start = Math.max(0, end - chunkOverlap);
        }

        return chunks;
    }

    /**
     * 给上传文件 chunk 表增加 PGVector 字段。
     */
    private void initUploadedChunkVectorColumn() {
        jdbcTemplate.execute("CREATE EXTENSION IF NOT EXISTS vector");

        String sql = "ALTER TABLE kb_uploaded_file_chunk " +
                "ADD COLUMN IF NOT EXISTS embedding vector(" + EmbeddingService.VECTOR_DIM + ")";

        jdbcTemplate.execute(sql);
    }

    /**
     * 为某个上传文件的所有 chunk 构建 embedding。
     * <p>
     * 计时口径：embedMs 只含 embed() 调用本身；dbUpdateMs 含 toVectorLiteral() 与 UPDATE，
     * 因为向量字面量只为写入服务。两者都用 nanoTime 累加 —— StopWatch 是毫秒级且被外层
     * embedding 段占用，不能在同一实例上嵌套 start，否则 currentTaskName() 会被子任务覆盖。
     */
    private EmbeddingStats buildEmbeddingsForFile(Long uploadedFileId) {
        String querySql = """
                SELECT id, content
                FROM kb_uploaded_file_chunk
                WHERE uploaded_file_id = ?
                ORDER BY chunk_index
                """;

        List<ChunkRow> chunks = jdbcTemplate.query(
                querySql,
                (rs, rowNum) -> new ChunkRow(
                        rs.getLong("id"),
                        rs.getString("content")
                ),
                uploadedFileId
        );

        long embedNanos = 0L;
        long missEmbedNanos = 0L;
        long dbNanos = 0L;
        int calls = 0;
        int cacheHits = 0;

        for (ChunkRow chunk : chunks) {
            long embedStart = System.nanoTime();
            EmbeddingService.EmbeddingResult result = embeddingService.embedWithMeta(chunk.content());
            long embedCost = System.nanoTime() - embedStart;
            embedNanos += embedCost;

            if (result.cached()) {
                cacheHits++;
            } else {
                missEmbedNanos += embedCost;
            }

            double[] embedding = result.vector();

            String updateSql = """
                    UPDATE kb_uploaded_file_chunk
                    SET embedding = CAST(? AS vector)
                    WHERE id = ?
                    """;

            long dbStart = System.nanoTime();
            String vectorLiteral = embeddingService.toVectorLiteral(embedding);
            jdbcTemplate.update(updateSql, vectorLiteral, chunk.id());
            dbNanos += System.nanoTime() - dbStart;

            calls++;
        }

        return new EmbeddingStats(calls, cacheHits,
                embedNanos / 1_000_000, missEmbedNanos / 1_000_000, dbNanos / 1_000_000);
    }

    /**
     * embedding 段的内部计数。
     *
     * @param calls        embed() 调用次数
     * @param cacheHits    Redis 命中次数（由 EmbeddingService.embedWithMeta 返回的 cached 标志累加）
     * @param embedMs      embed() 累计耗时，含命中与回源
     * @param missEmbedMs  仅未命中（真正调用 Ollama）的累计耗时
     * @param dbUpdateMs   向量序列化 + UPDATE 累计耗时
     */
    private record EmbeddingStats(int calls, int cacheHits, long embedMs, long missEmbedMs, long dbUpdateMs) {
    }

    private record ChunkRow(Long id, String content) {
    }
}
