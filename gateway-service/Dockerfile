# ============================================================
# gateway-service 多阶段镜像（F20 服务容器化）
# 用法：构建上下文必须是仓库根（compose 中 context: .），
#       因 parent pom 与 common/api 依赖模块位于仓库根下。
# ============================================================

# ---- 构建阶段：Maven + JDK 21 打出可执行 jar ----
# 离线/私有仓库场景由构建者在 docker build 时自行挂载 settings 与本地仓库缓存
# （如 docker build 内 -v 不可用，可在外层先 mvn package 再改 COPY 预打 jar）；默认走公共中央仓库
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /workspace
# 全量复制：父 pom 聚合 8 模块，-am 需要 common/api 源码在上下文中
# Parent pom declares all 6 modules: Maven must see the whole reactor, so copying
# one module at a time fails while reading the pom. Use the full build context and
# keep it small/secret-free via the repo-root .dockerignore.
COPY . .
RUN mvn -B -pl gateway-service -am -DskipTests package

# ---- 运行阶段：仅 JRE，非 root 运行 ----
FROM eclipse-temurin:21-jre
WORKDIR /app
# Nacos 3.1.1 / RocketMQ 客户端默认写 ${user.home}/logs/*；镜像内的 app 用户没有家目录，
# 预先创建并授权，避免非 root 运行时 Logback 初始化失败。
RUN groupadd -r app && useradd -r -g app app \
    && mkdir -p /app/logs/sentinel /home/app/logs/nacos /home/app/logs/rocketmqlogs \
    && chown -R app:app /app/logs /home/app
COPY --from=build /workspace/gateway-service/target/*.jar app.jar
USER app
EXPOSE 8080
ENTRYPOINT ["java", "-Dcsp.sentinel.log.dir=/app/logs/sentinel", "-jar", "app.jar"]
