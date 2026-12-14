const db = require("./db/index");

const sql = `
CREATE TABLE IF NOT EXISTS \`pool_update_logs\` (
  \`id\` int(11) NOT NULL AUTO_INCREMENT,
  \`content\` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT '更新内容',
  \`origin_series\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL DEFAULT NULL COMMENT '原分组',
  \`series_creater\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL DEFAULT NULL COMMENT '创建人',
  \`target_book\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL DEFAULT NULL COMMENT '目标卡池',
  \`status\` int(1) NOT NULL DEFAULT 1 COMMENT '状态：1正常，0已删除',
  \`create_time\` datetime NOT NULL COMMENT '创建时间',
  PRIMARY KEY (\`id\`) USING BTREE
) ENGINE = InnoDB CHARACTER SET = utf8mb4 COLLATE = utf8mb4_general_ci ROW_FORMAT = Dynamic COMMENT = '共建卡池更新日志表';
`;

console.log("正在创建 pool_update_logs 表...");
db.query(sql, (err, result) => {
  if (err) {
    console.error("创建表失败:", err);
    process.exit(1);
  }
  console.log("共建卡池更新日志表创建成功或已存在！");
  process.exit(0);
});
