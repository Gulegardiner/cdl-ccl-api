const express = require("express");
const router = express.Router();
const poolUpdateLogHandler = require("../../../services/poolUpdateLog");

// 获取共建卡池更新日志列表
router.post("/getLogList", poolUpdateLogHandler.getLogList);

// 发布共建卡池更新日志（仅超级管理员）
router.post("/createLog", poolUpdateLogHandler.createLog);

// 更新共建卡池更新日志（仅超级管理员）
router.post("/updateLog", poolUpdateLogHandler.updateLog);

// 删除共建卡池更新日志（仅超级管理员）
router.post("/deleteLog", poolUpdateLogHandler.deleteLog);

module.exports = router;
