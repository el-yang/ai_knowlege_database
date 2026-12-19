-- V2: 安装 pgvector、为切片表增加 embedding 列，并创建 HNSW 余弦索引。
-- 向量维度 768 与 EmbeddingService.VECTOR_DIM / nomic-embed-text 对齐；
-- 更换不同维度的模型时需要新增迁移并重新生成全部向量。
-- IF NOT EXISTS 用于兼容曾由应用运行期 DDL 补齐过列的存量数据库。

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE kb_text_chunk
    ADD COLUMN IF NOT EXISTS embedding vector(768);

ALTER TABLE kb_uploaded_file_chunk
    ADD COLUMN IF NOT EXISTS embedding vector(768);

-- 查询使用 <=>（余弦距离），opclass 必须匹配 vector_cosine_ops 才能命中索引。
CREATE INDEX IF NOT EXISTS idx_kb_text_chunk_embedding_hnsw_cosine
    ON kb_text_chunk USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_kb_uploaded_file_chunk_embedding_hnsw_cosine
    ON kb_uploaded_file_chunk USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
