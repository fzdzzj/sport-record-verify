package com.sportverify.record.db;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 存量库迁移脚本 USE 库限定词契约测试（TASK-267）。
 *
 * <p>纯 JVM 单测：动态扫描 sql/migrations/*.sql 全部迁移文件，断言每个文件均声明合法的
 * {@code USE (record_db|user_db|verify_db|leaderboard_db);} 库限定语句（本仓无 Flyway/Liquibase，migrate.sh
 * 逐文件灌库执行，缺 USE 即触发 ERROR 1046 No database selected 并中断全量迁移，
 * 造成其后脚本被静默漏执行）；并针对 add-leaderboard-daily-summary.sql 断言其显式声明
 * {@code USE record_db;}，且建表 DDL 与 sql/02-record-db.sql 末尾同名表逐字一致（两处人工同步契约）。</p>
 */
class SqlMigrationContractTest {

    /** 迁移必须显式选择当前项目拥有的 schema。 */
    private static final Pattern USE_STATEMENT =
            Pattern.compile("(?m)^\\s*USE\\s+(record_db|user_db|verify_db|leaderboard_db);");

    private static final String MIGRATIONS_DIR = "sql/migrations";

    private static final String LEADERBOARD_MIGRATION = MIGRATIONS_DIR + "/add-leaderboard-daily-summary.sql";

    private static final String LEADERBOARD_TABLE = "leaderboard_daily_summary";

    private static final String BADGE_MIGRATION = MIGRATIONS_DIR + "/add-user-badge-table.sql";

    private static final String BADGE_TABLE = "user_badge";

    @Test
    void everyMigrationFileDeclaresUseStatement_andLeaderboardSnapshotDdlMatchesMainDdl() throws IOException {
        Path migrationsDir = findRepoPath(MIGRATIONS_DIR);
        List<Path> sqlFiles;
        try (Stream<Path> list = Files.list(migrationsDir)) {
            sqlFiles = list
                    .filter(p -> p.getFileName().toString().endsWith(".sql"))
                    .sorted(Comparator.comparing(p -> p.getFileName().toString()))
                    .toList();
        }
        assertTrue(sqlFiles.size() >= 14,
                MIGRATIONS_DIR + " 下应至少存在 14 个迁移脚本，实际 " + sqlFiles.size());

        for (Path sqlFile : sqlFiles) {
            String relativePath = MIGRATIONS_DIR + "/" + sqlFile.getFileName();
            String content = Files.readString(sqlFile, StandardCharsets.UTF_8);
            assertTrue(USE_STATEMENT.matcher(content).find(),
                    relativePath + " 缺少合法的 USE 库限定语句，"
                            + "migrate.sh 执行将触发 No database selected 中断全量迁移");
        }

        String migrationContent = Files.readString(findRepoPath(LEADERBOARD_MIGRATION), StandardCharsets.UTF_8);
        assertTrue(migrationContent.contains("USE record_db;"),
                LEADERBOARD_MIGRATION + " 必须显式声明 USE record_db;");
        assertTrue(migrationContent.contains("`" + LEADERBOARD_TABLE + "`"),
                LEADERBOARD_MIGRATION + " 必须包含表名 " + LEADERBOARD_TABLE);

        String mainDdlContent = Files.readString(findRepoPath("sql/02-record-db.sql"), StandardCharsets.UTF_8);
        assertEquals(extractCreateTable(mainDdlContent, "sql/02-record-db.sql", LEADERBOARD_TABLE),
                extractCreateTable(migrationContent, LEADERBOARD_MIGRATION, LEADERBOARD_TABLE),
                LEADERBOARD_MIGRATION + " 的建表 DDL 必须与 sql/02-record-db.sql 末尾同名表逐字一致（两处人工同步）");

        String ownedSchema = Files.readString(findRepoPath("sql/06-leaderboard-db.sql"), StandardCharsets.UTF_8);
        String ownedSchemaMigration = Files.readString(findRepoPath(MIGRATIONS_DIR + "/add-leaderboard-owned-schema.sql"),
                StandardCharsets.UTF_8);
        assertEquals(ownedSchema.replace("\r\n", "\n"), ownedSchemaMigration.replace("\r\n", "\n"),
                "独立榜单库的首次建表与存量迁移必须一致");
    }

    /** 新装双写契约（TASK-269）：user_badge 建表 DDL 在主 DDL 与迁移脚本两处逐字一致。 */
    @Test
    void userBadgeMigrationDeclaresUseRecordDb_andBadgeDdlMatchesMainDdl() throws IOException {
        String migrationContent = Files.readString(findRepoPath(BADGE_MIGRATION), StandardCharsets.UTF_8);
        assertTrue(migrationContent.contains("USE record_db;"),
                BADGE_MIGRATION + " 必须显式声明 USE record_db;");
        assertTrue(migrationContent.contains("`" + BADGE_TABLE + "`"),
                BADGE_MIGRATION + " 必须包含表名 " + BADGE_TABLE);

        String mainDdlContent = Files.readString(findRepoPath("sql/02-record-db.sql"), StandardCharsets.UTF_8);
        assertEquals(extractCreateTable(mainDdlContent, "sql/02-record-db.sql", BADGE_TABLE),
                extractCreateTable(migrationContent, BADGE_MIGRATION, BADGE_TABLE),
                BADGE_MIGRATION + " 的建表 DDL 必须与 sql/02-record-db.sql 末尾同名表逐字一致（两处人工同步）");
    }

    /**
     * 新装海拔列契约：sql/02 逻辑表 track_point、sql/04 热分片 0..15、sql/05 归档分片 0..15
     * 的建表 DDL 均含 `ele DECIMAL(8,2) DEFAULT NULL COMMENT '海拔（米）'`（0 合法、NULL 无数据）。
     */
    @Test
    void newInstallDdls_defineEleColumn_onLogicalHotAndArchiveTables() throws IOException {
        String main = Files.readString(findRepoPath("sql/02-record-db.sql"), StandardCharsets.UTF_8);
        assertEleColumn(extractCreateTable(main, "sql/02-record-db.sql", "track_point"));

        String hot = Files.readString(findRepoPath("sql/04-track-point-shards.sql"), StandardCharsets.UTF_8);
        String archive = Files.readString(findRepoPath("sql/05-track-point-archive-shards.sql"), StandardCharsets.UTF_8);
        for (int i = 0; i < 16; i++) {
            assertEleColumn(extractCreateTable(hot, "sql/04-track-point-shards.sql", "track_point_" + i));
            assertEleColumn(extractCreateTable(archive, "sql/05-track-point-archive-shards.sql",
                    "track_point_archive_" + i));
        }
    }

    /**
     * 存量海拔迁移契约：覆盖逻辑表（若存在）+ 16 热分片 + 16 归档分片共 33 表；每表均以
     * information_schema.tables/columns 判断「表存在且列不存在」才 ALTER，缺表或列已存在时跳过，
     * 因此可重复执行且对不存在的分片安全。
     */
    @Test
    void addTrackElevationMigration_covers33Tables_andSkipsMissingOrExisting() throws IOException {
        String migrationPath = MIGRATIONS_DIR + "/add-track-elevation.sql";
        String content = Files.readString(findRepoPath(migrationPath), StandardCharsets.UTF_8);
        // 断言行序时忽略签出时的 CRLF/LF 差异
        String normalized = content.replace("\r\n", "\n");
        assertTrue(content.contains("USE record_db;"), migrationPath + " 必须显式声明 USE record_db;");
        assertTrue(content.contains("information_schema.tables"), "必须判断表是否存在（缺表跳过而非失败）");
        assertTrue(content.contains("information_schema.columns"), "必须判断列是否已存在（可重复执行）");

        List<String> tables = new ArrayList<>();
        tables.add("track_point");
        for (int i = 0; i < 16; i++) {
            tables.add("track_point_" + i);
            tables.add("track_point_archive_" + i);
        }
        for (String table : tables) {
            assertTrue(content.contains("table_name = '" + table + "'"),
                    migrationPath + " 未覆盖表 " + table);
            assertTrue(content.contains("ALTER TABLE `" + table + "` ADD COLUMN `ele` DECIMAL(8,2) "
                            + "DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`"),
                    migrationPath + " 缺少 " + table + ".ele 的条件 ALTER");
        }
        assertEquals(33, countOccurrences(content, "ADD COLUMN `ele`"),
                "应恰有 33 段 ele 列迁移（1 逻辑 + 16 热 + 16 归档）");
        assertEquals(33, countOccurrences(content, "column_name = 'ele') = 0"), "每段均以列不存在为前置条件");
        assertEquals(33, countOccurrences(normalized, ") = 1\n    AND (SELECT COUNT(*) FROM information_schema.columns"),
                "每段均以表存在为前置条件");
        assertTrue(content.contains("'SELECT ''track_point.ele skipped (table absent or column exists)''"),
                "缺表/列已存在走 skip 分支，重复执行不报错");
    }

    /** 活动身份指纹：新装 DDL 与存量迁移同时提供列 + 用户内唯一键，迁移按条件幂等。 */
    @Test
    void activityFingerprintDdl_andMigration_coverColumnAndUniqueKey() throws IOException {
        String main = Files.readString(findRepoPath("sql/02-record-db.sql"), StandardCharsets.UTF_8);
        assertTrue(main.contains("`activity_fingerprint` CHAR(64) DEFAULT NULL COMMENT"),
                "sql/02 sport_record 必须含 activity_fingerprint 列");
        assertTrue(main.contains("UNIQUE KEY `uk_user_activity_fingerprint` (`user_id`, `activity_fingerprint`)"),
                "sql/02 sport_record 必须含用户内活动唯一键");

        String migrationPath = MIGRATIONS_DIR + "/add-record-activity-fingerprint.sql";
        String content = Files.readString(findRepoPath(migrationPath), StandardCharsets.UTF_8);
        assertTrue(content.contains("USE record_db;"), migrationPath + " 必须显式声明 USE record_db;");
        assertTrue(content.contains("ADD COLUMN `activity_fingerprint` CHAR(64) DEFAULT NULL"),
                migrationPath + " 缺少 activity_fingerprint 列迁移");
        assertTrue(content.contains("ADD UNIQUE KEY `uk_user_activity_fingerprint` (`user_id`, `activity_fingerprint`)"),
                migrationPath + " 缺少 uk_user_activity_fingerprint 唯一键迁移");
        assertTrue(content.contains("column_name = 'activity_fingerprint') = 0"),
                "列迁移必须以 information_schema.columns 判断幂等");
        assertTrue(content.contains("index_name = 'uk_user_activity_fingerprint') = 0"),
                "唯一键迁移必须以 information_schema.statistics 判断幂等");
    }

    private static void assertEleColumn(String createTableDdl) {
        assertTrue(Pattern.compile("`ele`\\s+DECIMAL\\(8,2\\) DEFAULT NULL COMMENT '海拔（米）'")
                        .matcher(createTableDdl).find(),
                "轨迹表 DDL 缺少 ele DECIMAL(8,2) DEFAULT NULL COMMENT '海拔（米）':\n" + createTableDdl);
    }

    private static int countOccurrences(String content, String needle) {
        int count = 0;
        int from = 0;
        while ((from = content.indexOf(needle, from)) >= 0) {
            count++;
            from += needle.length();
        }
        return count;
    }

    private static String extractCreateTable(String content, String source, String table) {
        int start = content.indexOf("CREATE TABLE IF NOT EXISTS `" + table + "`");
        assertTrue(start >= 0, source + " 未找到 " + table + " 的 CREATE TABLE 语句");
        int end = content.indexOf(';', start);
        assertTrue(end > start, source + " 的 " + table + " CREATE TABLE 语句缺少收尾分号");
        return content.substring(start, end + 1);
    }

    private static Path findRepoPath(String relativePath) {
        Path dir = Paths.get("").toAbsolutePath();
        while (dir != null) {
            Path candidate = dir.resolve(relativePath);
            if (Files.isDirectory(candidate) || Files.isRegularFile(candidate)) {
                return candidate;
            }
            dir = dir.getParent();
        }
        throw new IllegalStateException("找不到 " + relativePath + "（自 " + Paths.get("").toAbsolutePath() + " 向上查找）");
    }
}
