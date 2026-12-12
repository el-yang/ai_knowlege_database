# =============================================================================
# ai-knowledge-base —— 三阶段构建
#   阶段 1  frontend : node:20       把 React/Vite 源码编译成静态文件
#   阶段 2  build    : maven + JDK17 把 Java 源码 + 前端产物打成可执行 jar
#   阶段 3  runtime  : JRE17 + tesseract  只放 jar 和 OCR 引擎
# 构建：docker build -t ai-knowledge-base:latest .
#
# 需要 BuildKit（Docker 23+ 默认开启）才能用 RUN --mount=type=cache；
# 若在很老的 Docker 上构建，删掉所有 --mount=... 续行即可，功能不变只是变慢。
# =============================================================================


# =============================================================================
# 阶段 1：frontend —— 前端编译
# 这一阶段的所有产出只有一个目录：/build/src/main/resources/static
# =============================================================================
FROM node:20 AS frontend

# 把 npm registry 指向 npmmirror（阿里系国内镜像）。
# 删掉这行：npm ci 会去 registry.npmjs.org 拉包，国内常见几 KB/s 或直接超时失败。
ENV NPM_CONFIG_REGISTRY=https://registry.npmmirror.com

# 工作目录刻意对齐仓库结构：frontend/ 与 src/ 同级。
# 原因：vite.config.ts 里 outDir 写的是 ../src/main/resources/static（相对 frontend/）。
# 删掉 / 改成别的目录：vite build 会写到镜像里一个没人取的位置，阶段 2 拷不到产物。
WORKDIR /build

# 先只拷两个依赖清单。这一层只在 package.json / package-lock.json 变化时失效，
# 改 .tsx 业务代码不会触发重新装依赖。
# 删掉这层的独立缓存价值（把清单和源码一起拷）：每次改前端代码都要重装全部依赖。
COPY frontend/package.json frontend/package-lock.json ./frontend/

# 切到 frontend/，后续 COPY 的相对路径和 npm 命令都在这里执行。
WORKDIR /build/frontend

# npm ci 严格按 package-lock.json 安装（比 npm install 快、且可复现）；
# --mount=type=cache 把 npm 缓存目录挂出来，跨构建复用已下载的 tarball。
# 删掉缓存挂载：结果一致，但每次构建都要重新下载全部依赖。
# 注意：npm ci 要求 lock 文件与 package.json 严格一致，两者不同步时这层会直接报错。
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

# 拷入前端源码（index.html、src/、tsconfig.json、vite.config.ts）。
# 删掉这行：下面 build 时 tsc 找不到任何输入文件，直接失败。
COPY frontend/ ./

# 执行 "tsc --noEmit && vite build"：先类型检查再打包，
# 产物写到 /build/src/main/resources/static（Vite 会自动创建多级父目录）。
# 删掉这层：阶段 2 没有静态文件可拷，最终镜像里访问 / 会 404，前端整体缺失。
RUN npm run build


# =============================================================================
# 阶段 2：build —— 后端编译打包
# 基础镜像自带 Maven 3.9 + JDK 17（pom.xml 里 java.version=17）
# =============================================================================
FROM maven:3.9-eclipse-temurin-17 AS build

# 阿里云 Maven 镜像写成独立文件，构建时用 -s 显式指定。
# 为什么不写 /root/.m2/settings.xml：下面把 /root/.m2 挂成了 cache mount，
# 挂在 /root/.m2 里的文件会被挂载点覆盖掉，settings.xml 会"看不见"。
# 删掉这层：所有依赖走 repo.maven.apache.org，首次构建通常从几分钟变成十几分钟甚至失败。
RUN cat > /opt/maven-settings.xml <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.0.0 https://maven.apache.org/xsd/settings-1.0.0.xsd">
  <mirrors>
    <mirror>
      <id>aliyun-public</id>
      <name>Aliyun Public Repository</name>
      <url>https://maven.aliyun.com/repository/public</url>
      <mirrorOf>central</mirrorOf>
    </mirror>
  </mirrors>
</settings>
EOF

WORKDIR /build

# 只拷依赖清单和 wrapper（pom.xml / mvnw / .mvn）。
# 这是整个文件最关键的缓存设计：只要 pom.xml 不变，下面"预下载依赖"那层永远命中缓存，
# 改 Java 代码时直接跳过依赖下载。删掉这种拆分（改成 COPY . .）：每次改一行 Java 都要重下全部依赖。
COPY pom.xml ./
COPY mvnw ./
COPY .mvn/ ./.mvn/

# mvnw 会自己去下载 apache-maven-3.9.16-bin.zip（distributionUrl 指向 Maven 中央仓库），
# 这一步发生在 Maven 启动之前，settings.xml 的 mirror 管不到它，只能靠 wrapper 自己的变量改源。
# 删掉这行：wrapper 从 repo.maven.apache.org 下 9MB 的 Maven，国内经常卡住甚至超时。
ENV MVNW_REPOURL=https://maven.aliyun.com/repository/public

# Windows 检出时 mvnw 可能没有执行位（.gitattributes 只保证换行符是 LF）。
# 删掉这行：Linux 上执行 ./mvnw 报 "Permission denied"。
RUN chmod +x mvnw

# 只解析依赖、不编译，把 jar 全部灌进 /root/.m2 缓存。
# 这样"改代码"和"改依赖"两条路径彻底分开：只有 pom.xml 变了才重新联网。
# 删掉这层：功能不受影响，但下面 package 那层会把依赖下载和编译绑在一起，缓存命中率变低。
# 若某些冷门插件让 go-offline 报错，可换成 dependency:resolve，或直接删掉本层。
RUN --mount=type=cache,target=/root/.m2 \
    ./mvnw -B -s /opt/maven-settings.xml -DskipTests dependency:go-offline

# 拷入后端源码。.dockerignore 已经把 target/、.git/、.env 排除在外，
# 所以这里不会把本地编译产物或真实密钥带进镜像。
COPY src/ ./src/

# 用阶段 1 的产物覆盖静态资源目录，最终 jar 里就自带前端页面（Spring Boot 直接托管 static）。
# 放在 COPY src 之后是刻意的：让镜像里的前端文件以本次构建结果为准，
# 不会残留仓库里提交过的旧 assets。删掉这行：jar 里没有前端，接口能用但页面打不开。
COPY --from=frontend /build/src/main/resources/static ./src/main/resources/static

# 打包。-B 关闭交互输出（日志更适合 CI），-DskipTests 跳过测试
# （测试依赖外部 PostgreSQL / Redis / Ollama，构建容器里没有这些服务，跑了必然失败）。
# 打包完用 find 把可执行 jar 归一化成固定名字 /build/app.jar：
# 因为 target/ 下同时存在 *.jar.original 之类的文件，直接 COPY *.jar 容易多匹配而报错。
# 删掉这层：没有 jar 可拷，阶段 3 直接失败。
RUN --mount=type=cache,target=/root/.m2 \
    ./mvnw -B -s /opt/maven-settings.xml package -DskipTests \
 && find target -maxdepth 1 -name '*.jar' ! -name '*-plain.jar' ! -name '*-sources.jar' \
      -exec cp {} /build/app.jar \;


# =============================================================================
# 阶段 3：runtime —— 运行镜像
# 只保留 JRE + OCR 引擎 + jar，镜像比阶段 2 小一个数量级
# =============================================================================
FROM eclipse-temurin:17-jre-jammy

# 时区设成上海。删掉：容器默认 UTC，日志时间比本地早/晚 8 小时，排查问题对不上时间线。
ENV TZ=Asia/Shanghai

# 装三样东西：
#   tesseract-ocr           —— 识别引擎本体（tess4j 只是 JNI 封装，jar 里不含引擎）
#   tesseract-ocr-chi-sim   —— 简体中文语言包 chi_sim.traineddata（application.yml 用的是 chi_sim+eng）
#   tesseract-ocr-eng       —— 英文包，与中文一起用；curl 供下面的 HEALTHCHECK 用
# 删掉这一整层：应用能启动，但上传图片走 OCR 时会抛 TesseractException / UnsatisfiedLinkError。
# 最后清 apt 索引，能省约 30MB 镜像体积。
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr \
      tesseract-ocr-chi-sim \
      tesseract-ocr-eng \
      curl \
 && rm -rf /var/lib/apt/lists/*

# 把 tessdata 目录固定成 /opt/tessdata，供 Java 侧读取。
# jammy 上的 tesseract 是 4.x，语言包实际落在 /usr/share/tesseract-ocr/4.00/tessdata（路径带版本号）。
# 用软链接固定路径，Java 配置就不用跟着基础镜像变。
# 末尾 test 是构建期断言：语言包缺失就让构建失败，而不是等到线上 OCR 才报错。
# （换成 tesseract 5.x 的基础镜像时，把 4.00 改成对应版本目录即可。）
RUN ln -sfn /usr/share/tesseract-ocr/4.00/tessdata /opt/tessdata \
 && test -f /opt/tessdata/chi_sim.traineddata

# 覆盖 application.yml 里 ocr.tesseract.data-path 的默认值（那是 Windows 路径 C:/Program Files/...）。
# 删掉这两行：容器里找不到 traineddata，OCR 一定失败——这是最容易漏、也最难从日志看出原因的一处。
ENV TESSERACT_DATA_PATH=/opt/tessdata
ENV TESSDATA_PREFIX=/opt/tessdata

# 创建非 root 用户。删掉：容器内进程以 root 运行，逃逸风险和被挂载卷的权限问题都更大。
RUN groupadd --system app \
 && useradd --system --gid app --home-dir /app --shell /usr/sbin/nologin app

# 工作目录 /app。application.yml 里 import 的 "optional:file:./.env" 就是相对这个目录解析；
# 镜像里不放 .env（.dockerignore 已排除），配置一律由环境变量注入。
WORKDIR /app

# 只把归一化后的 jar 拷进运行镜像，--chown 保证非 root 用户可读。
# 删掉 --chown：USER app 之后读不到 root 属主的 jar，启动即 Permission denied。
COPY --from=build --chown=app:app /build/app.jar /app/app.jar

# JVM 参数：
#   MaxRAMPercentage=75      —— 按容器内存上限算堆（17 支持容器感知，不会再看宿主机内存）
#   java.awt.headless=true   —— PDFBox / tess4j 会碰 AWT 图像类，无头环境必须关掉 GUI 初始化
# 删掉 MaxRAMPercentage：堆默认按物理机 1/4 算，容器被限到 512MB 时容易 OOMKilled。
ENV JAVA_OPTS="-XX:MaxRAMPercentage=75.0 -Djava.awt.headless=true -Duser.timezone=Asia/Shanghai"

# 声明服务端口。纯元数据，不会真的开端口；删掉不影响运行，
# 但 docker run -P 随机映射和部分托管平台（Coolify 等）就读不到端口提示。
EXPOSE 8080

# 健康检查：打首页（前端产物已打进 jar，GET / 返回 200）。
# 删掉：docker ps 显示的状态只代表进程还活着，不代表 Spring 上下文启动完成、数据库连上了。
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:8080/ || exit 1

# 运行期日志目录：必须在镜像里预创建并归属 app 用户。
# 为什么不能靠应用自己建：logback 的 RollingFileAppender 启动时会 mkdir -p /app/logs，
# 而 /app 由 WORKDIR 以 root 身份创建（属主 root、模式 755），USER app 写不进去；
# 建目录失败会让 logback 报 ERROR，Spring Boot 3 把 logback 的 ERROR 状态视为配置错误，
# 直接终止启动 —— 表现为容器 exit 1、堆栈停在这条 AppenderModelHandler.postHandle 上，
# 与数据库/端口无关，很容易误判成依赖没起来。删掉本行：容器启动即崩溃。
#
# 只 chown 新建的目录，不要 chown -R /app：overlayfs 里改属主会把文件复制进新层，
# 而 /app/app.jar 有上百 MB（含 POI / Tess4J 与前端产物），镜像会凭空大一倍，
# 直接把"首次拉镜像超时"这个已知问题放大。
RUN mkdir -p /app/logs && chown app:app /app/logs

# 切到非 root 用户运行。必须在 COPY 和 apt 之后，否则装不了包。
USER app

# 启动。exec 形式保证 java 是 PID 1，能直接收到 docker stop 的 SIGTERM，
# Spring Boot 的优雅停机（等在途请求结束）才会真正生效。
# 用 sh -c 是为了让 $JAVA_OPTS 在运行时展开（exec 形式不展开变量）。
# 删掉 exec：信号发给 sh，java 收不到 SIGTERM，停容器要等 10 秒超时后被 SIGKILL 强杀。
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar /app/app.jar"]
