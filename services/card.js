const db = require("../db/index");
const jwt = require("jsonwebtoken");
const jwtconfig = require("../jwt_config/index.js");
const fs = require("fs");
const path = require("path");

// 解析请求中的用户账号
function getAccountFromRequest(req) {
  if (req.auth && req.auth.account) {
    return req.auth.account;
  }
  if (req.body && req.body.account) {
    return req.body.account;
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.split(" ")[1];
    try {
      const decoded = jwt.verify(token, jwtconfig.jwtSecretKey);
      if (decoded && decoded.account) {
        return decoded.account;
      }
    } catch (e) {
      // 忽略无效或过期的 token
    }
  }
  return null;
}


// 获取卡片列表（支持按 book_id 或 series_id 筛选和分页）
exports.getCardList = (req, res) => {
  let { page, limit, book_id, series_id, keyword, creater_name, creater_account, rarity, name } = req.body;
  const queryConditions = [];
  const queryValues = [];

  const userAccount = getAccountFromRequest(req);
  if (userAccount) {
    queryValues.push(userAccount);
  }

  if (book_id) {
    queryConditions.push("c.book_id = ?");
    queryValues.push(book_id);
  }
  if (series_id) {
    queryConditions.push("c.series_id = ?");
    queryValues.push(series_id);
  }
  if (keyword) {
    const rawWords = keyword.trim().split(/\s+/);
    const tokens = [];
    for (const word of rawWords) {
      if (!word) continue;
      const segments = word.match(/[\u4e00-\u9fa5]+|[a-zA-Z0-9]+/g);
      if (segments && segments.length > 0) {
        tokens.push(...segments);
      } else {
        tokens.push(word);
      }
    }

    if (tokens.length > 0) {
      const conditions = [];
      tokens.forEach(token => {
        conditions.push("(c.name LIKE ? OR c.series_name LIKE ? OR c.note LIKE ? OR c.creater_name LIKE ?)");
        queryValues.push(`%${token}%`, `%${token}%`, `%${token}%`, `%${token}%`);
      });
      queryConditions.push(`(${conditions.join(" AND ")})`);
    }
  }
  if (creater_account) {
    queryConditions.push("c.creater_account = ?");
    queryValues.push(creater_account);
  }
  if (rarity) {
    queryConditions.push("c.rarity = ?");
    queryValues.push(rarity);
  }
  if (name) {
    queryConditions.push("c.name LIKE ?");
    queryValues.push(`%${name}%`);
  }

  let sql = "";
  if (userAccount) {
    sql = "SELECT c.*, COALESCE(uc.owned_count, 0) AS owned_count, COALESCE(uc.is_liked, 0) AS is_liked, COALESCE(uc.un_want, 0) AS un_want, COALESCE(uc.already_changed, 0) AS already_changed, uc.price_desc FROM cards c LEFT JOIN user_cards uc ON c.card_id = uc.card_id AND uc.account = ?";
  } else {
    sql = "SELECT c.*, 0 AS owned_count, 0 AS is_liked, 0 AS un_want, 0 AS already_changed, NULL AS price_desc FROM cards c";
  }

  if (queryConditions.length) {
    sql += ` WHERE ${queryConditions.join(" AND ")}`;
  }
  sql += " ORDER BY c.created_at ASC";

  db.query(sql, queryValues, (err, result) => {
    if (err) {
      return res.send({
        status: 500,
        message: "数据库查询失败",
        error: err,
      });
    }
    const total = result.length;

    // 分页
    if (page && limit) {
      const offset = (page - 1) * limit;
      sql += ` LIMIT ? OFFSET ?`;
      queryValues.push(limit, offset);
    }

    db.query(sql, queryValues, (err, result) => {
      if (err) {
        return res.send({
          status: 500,
          message: "数据库查询失败",
          error: err,
        });
      }
      return res.send({
        status: 200,
        message: "获取卡片列表成功",
        data: result,
        total,
        pagination: page && limit ? { page, limit, total } : undefined,
      });
    });
  });
};

// 获取单个卡片详情
exports.getCardDetail = (req, res) => {
  const { card_id } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  let sql;
  let queryValues;
  if (userAccount) {
    sql = "SELECT c.*, COALESCE(uc.owned_count, 0) AS owned_count, COALESCE(uc.is_liked, 0) AS is_liked, COALESCE(uc.un_want, 0) AS un_want, COALESCE(uc.already_changed, 0) AS already_changed, uc.price_desc FROM cards c LEFT JOIN user_cards uc ON c.card_id = uc.card_id AND uc.account = ? WHERE c.card_id = ?";
    queryValues = [userAccount, card_id];
  } else {
    sql = "SELECT c.*, 0 AS owned_count, 0 AS is_liked, 0 AS un_want, 0 AS already_changed, NULL AS price_desc FROM cards c WHERE c.card_id = ?";
    queryValues = [card_id];
  }

  db.query(sql, queryValues, (err, result) => {
    if (err) return res.cc(err);
    if (result.length === 0) {
      return res.send({
        status: 404,
        message: "卡片不存在",
      });
    }
    return res.send({
      status: 200,
      message: "获取卡片详情成功",
      data: result[0],
    });
  });
};

// 新增卡片
exports.createCard = (req, res) => {
  const {
    card_id,
    book_id,
    series_id,
    name,
    image_url,
    back_image_url,
    rarity,
    series_name,
    display_style,
    orientation,
    note,
    owned_count,
    onlyId,
    account,
  } = req.body;

  if (!card_id || !book_id || !name) {
    return res.send({
      status: 400,
      message: "card_id、book_id 和 name 不能为空",
    });
  }

  // 【安全修复】creater_account 和 creater_name 必须从 JWT token 中获取，不信任前端传入的值
  // 防止用户通过篡改 localStorage 伪造创建者身份
  const tokenAccount = getAccountFromRequest(req);
  if (!tokenAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法创建卡片",
    });
  }

  // 从数据库查询当前登录用户的真实信息
  const userSql = "SELECT account, nickname FROM users WHERE account = ?";
  db.query(userSql, [tokenAccount], (userErr, userResults) => {
    if (userErr) return res.cc(userErr);
    if (userResults.length === 0) {
      return res.send({
        status: 403,
        message: "用户不存在，无法创建卡片",
      });
    }

    const realAccount = userResults[0].account;
    const realNickname = userResults[0].nickname || realAccount;

    // 检查 card_id 是否已存在
    const checkSql = "SELECT * FROM cards WHERE card_id = ?";
    db.query(checkSql, card_id, (err, results) => {
      if (err) return res.cc(err);
      if (results.length > 0) {
        return res.send({
          status: 500,
          message: "卡片ID已存在",
        });
      }

      // 检查关联的卡池是否存在
      const bookSql = "SELECT * FROM books WHERE book_id = ?";
      db.query(bookSql, book_id, (err, bookResults) => {
        if (err) return res.cc(err);
        if (bookResults.length === 0) {
          return res.send({
            status: 400,
            message: "关联的卡池不存在",
          });
        }

        // 如果传了 series_id，检查关联的分组是否存在
        if (series_id) {
          const seriesSql = "SELECT * FROM series WHERE series_id = ?";
          db.query(seriesSql, series_id, (err, seriesResults) => {
            if (err) return res.cc(err);
            if (seriesResults.length === 0) {
              return res.send({
                status: 400,
                message: "关联的分组不存在",
              });
            }
            doInsert();
          });
        } else {
          doInsert();
        }
      });

      function doInsert() {
        const now = Date.now();
        const sql = "INSERT INTO cards SET ?";
        db.query(
          sql,
          {
            card_id,
            book_id,
            series_id: series_id || null,
            name,
            image_url: image_url || null,
            back_image_url: back_image_url || null,
            rarity: rarity || null,
            series_name: series_name || '',
            display_style: display_style || "card",
            orientation: orientation || "portrait",
            note: note || null,
            owned_count: 0,
            onlyId: onlyId || null,
            account: account || null,
            creater_name: realNickname,
            creater_account: realAccount,
            created_at: now,
            updated_at: now,
          },
          (err, result) => {
            if (err) return res.cc(err);
            if (result.affectedRows !== 1) {
              return res.send({
                status: 500,
                message: "新增卡片失败",
              });
            }

            // 如果存在账户并且指定了拥有数量，则写入用户关系表
            const userAccount = realAccount;
            if (userAccount && owned_count !== undefined) {
              const insertRelationSql = "INSERT INTO user_cards (account, card_id, owned_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?)";
              db.query(insertRelationSql, [userAccount, card_id, owned_count || 0, now, now], (err) => {
                if (err) return res.cc(err);
                return res.send({
                  status: 200,
                  message: "新增卡片成功",
                });
              });
            } else {
              return res.send({
                status: 200,
                message: "新增卡片成功",
              });
            }
          }
        );
      }
    });
  });
};

// 更新卡片
exports.updateCard = (req, res) => {
  const { card_id, ...fields } = req.body;

  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  // 权限校验：已审核卡池（pass）仅 superadmin 可修改，其他状态任意登录用户可修改
  const userIdentity = req.auth ? req.auth.identity : null;
  const checkBookSql = "SELECT b.status AS book_status FROM cards c LEFT JOIN books b ON c.book_id = b.book_id WHERE c.card_id = ?";
  db.query(checkBookSql, [card_id], (err, bookResults) => {
    if (err) {
      return res.send({
        status: 500,
        message: "数据库查询失败",
        error: err,
      });
    }
    if (bookResults.length === 0) {
      return res.send({
        status: 404,
        message: "卡片不存在",
      });
    }
    const book_status = bookResults[0].book_status;
    if (book_status === 'pass' && userIdentity !== 'superadmin') {
      return res.send({
        status: 403,
        message: "权限不足，已审核卡池的卡片仅超级管理员可修改",
      });
    }
    if (!userIdentity) {
      return res.send({
        status: 401,
        message: "未登录，无法修改卡片",
      });
    }

    doUpdateCard();
  });

  function doUpdateCard() {
  const userAccount = getAccountFromRequest(req);
  let ownedCountUpdatePromise = null;

  // 如果修改了 owned_count，从 fields 中剥离并单独更新 user_cards 表
  if ('owned_count' in fields) {
    const owned_count = Number(fields.owned_count);
    const reason = fields.reason;
    delete fields.owned_count;
    delete fields.reason;

    if (!userAccount) {
      return res.send({
        status: 400,
        message: "未登录或未指定账户，无法修改卡片拥有数",
      });
    }

    ownedCountUpdatePromise = new Promise((resolve, reject) => {
      const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
      db.query(checkSql, [userAccount, card_id], (err, results) => {
        if (err) return reject(err);
        const now = Date.now();
        if (results.length > 0) {
          const old_owned_count = results[0].owned_count || 0;
          const current_un_want = results[0].un_want || 0;
          const current_already_changed = results[0].already_changed || 0;
          let new_un_want = current_un_want;
          let new_already_changed = current_already_changed;
          if (owned_count < old_owned_count) {
            const diff = old_owned_count - owned_count;
            if (reason === 'correction') {
              const res_un_want = current_un_want - diff;
              new_un_want = (owned_count > 0 && res_un_want < 1) ? 1 : Math.max(0, res_un_want);
              new_already_changed = current_already_changed;
            } else {
              new_un_want = Math.max(0, current_un_want - diff);
              new_already_changed = current_already_changed + diff;
            }
          }
          const updateSql = "UPDATE user_cards SET owned_count = ?, un_want = ?, already_changed = ?, updated_at = ? WHERE account = ? AND card_id = ?";
          db.query(updateSql, [owned_count, new_un_want, new_already_changed, now, userAccount, card_id], (err, result) => {
            if (err) return reject(err);
            resolve(result);
          });
        } else {
          const insertSql = "INSERT INTO user_cards (account, card_id, owned_count, un_want, already_changed, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)";
          db.query(insertSql, [userAccount, card_id, owned_count, now, now], (err, result) => {
            if (err) return reject(err);
            resolve(result);
          });
        }
      });
    });
  }

  function finishUpdate() {
    if (Object.keys(fields).length === 0) {
      if (ownedCountUpdatePromise) {
        return res.send({
          status: 200,
          message: "更新卡片拥有数量成功",
        });
      } else {
        return res.send({
          status: 400,
          message: "未提供任何需要更新的字段",
        });
      }
    }

    // 如果修改了 book_id，检查新卡池是否存在
    if (fields.book_id) {
      const bookSql = "SELECT * FROM books WHERE book_id = ?";
      db.query(bookSql, fields.book_id, (err, bookResults) => {
        if (err) return res.cc(err);
        if (bookResults.length === 0) {
          return res.send({
            status: 400,
            message: "关联的卡池不存在",
          });
        }
        checkSeriesAndUpdate();
      });
    } else {
      checkSeriesAndUpdate();
    }

    function checkSeriesAndUpdate() {
      // 如果修改了 series_id，检查新分组是否存在，并同步更新 series_name
      if ('series_id' in fields) {
        const sId = fields.series_id;
        if (!sId || sId === 'none' || sId === '') {
          fields.series_id = null;
          fields.series_name = null;
          doUpdate();
        } else {
          const seriesSql = "SELECT * FROM series WHERE series_id = ?";
          db.query(seriesSql, [sId], (err, seriesResults) => {
            if (err) return res.cc(err);
            if (seriesResults.length === 0) {
              return res.send({
                status: 400,
                message: "关联的分组不存在",
              });
            }
            fields.series_name = seriesResults[0].name;
            doUpdate();
          });
        }
      } else {
        doUpdate();
      }
    }

    function doUpdate() {
      // 更新时间戳
      fields.updated_at = Date.now();

      const updates = Object.keys(fields)
        .map((key) => `${key} = ?`)
        .join(", ");
      const values = [...Object.values(fields), card_id];
      const sql = `UPDATE cards SET ${updates} WHERE card_id = ?`;

      db.query(sql, values, (err, result) => {
        if (err) {
          return res.send({
            status: 500,
            message: "更新失败",
            error: err,
          });
        }
        if (result.affectedRows === 0) {
          return res.send({
            status: 404,
            message: "卡片不存在或未修改任何字段",
          });
        }
        return res.send({
          status: 200,
          message: "卡片更新成功",
        });
      });
    }
  }

  if (ownedCountUpdatePromise) {
    ownedCountUpdatePromise
      .then(() => {
        finishUpdate();
      })
      .catch((err) => {
        res.cc(err);
      });
  } else {
    finishUpdate();
  }
  } // end doUpdateCard
};

// 辅助函数：安全删除服务器上的文件
const deleteFile = (urlPath) => {
  if (!urlPath) return;
  try {
    // 1. 去除 URL 中的查询参数和 hash (例如 ?t=123456 或 #hash)
    let cleanPath = urlPath.split("?")[0].split("#")[0];

    // 2. 如果是完整的 URL (以 http:// 或 https:// 开头)，提取其 pathname
    if (cleanPath.startsWith("http://") || cleanPath.startsWith("https://")) {
      try {
        cleanPath = new URL(cleanPath).pathname;
      } catch (e) {
        const match = cleanPath.match(/^https?:\/\/[^\/]+(\/.*)$/);
        if (match) cleanPath = match[1];
      }
    }

    // 3. 构建绝对路径
    const basePublicDir = path.resolve(__dirname, "../public");
    const absolutePath = path.join(basePublicDir, cleanPath);

    // 写入 debug 日志到文件，以便查阅
    try {
      fs.appendFileSync(
        path.join(__dirname, "../delete_debug.log"),
        `[${new Date().toLocaleString()}] deleteFile:\n- 原 urlPath: ${urlPath}\n- 清理后 cleanPath: ${cleanPath}\n- 解析绝对路径 absolutePath: ${absolutePath}\n- 是否存在: ${fs.existsSync(absolutePath)}\n`
      );
    } catch (_) {}

    if (fs.existsSync(absolutePath)) {
      fs.unlinkSync(absolutePath);
      try {
        fs.appendFileSync(path.join(__dirname, "../delete_debug.log"), `- 成功删除文件\n\n`);
      } catch (_) {}
    } else {
      try {
        fs.appendFileSync(path.join(__dirname, "../delete_debug.log"), `- 文件不存在，跳过删除\n\n`);
      } catch (_) {}
    }
  } catch (err) {
    console.error(`Failed to delete file ${urlPath}:`, err);
    try {
      fs.appendFileSync(
        path.join(__dirname, "../delete_debug.log"),
        `Error deleting ${urlPath}: ${err.stack}\n\n`
      );
    } catch (_) {}
  }
};

// 删除卡片
exports.deleteCard = (req, res) => {
  const { card_id } = req.body;

  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  // 1. 先查询卡片数据获取图片路径和卡池状态
  const selectSql = `SELECT c.image_url, c.back_image_url, b.status AS book_status 
                     FROM cards c 
                     LEFT JOIN books b ON c.book_id = b.book_id 
                     WHERE c.card_id = ?`;
  db.query(selectSql, [card_id], (err, results) => {
    if (err) {
      return res.send({
        status: 500,
        message: "数据库查询失败",
        error: err,
      });
    }
    if (results.length === 0) {
      return res.send({
        status: 404,
        message: "卡片不存在",
      });
    }

    const { image_url, back_image_url, book_status } = results[0];

    // 2. 权限校验：已审核卡池（pass）仅 superadmin 可删除，其他状态任意登录用户可删除
    const userIdentity = req.auth ? req.auth.identity : null;
    if (book_status === 'pass' && userIdentity !== 'superadmin') {
      return res.send({
        status: 403,
        message: "权限不足，已审核卡池的卡片仅超级管理员可删除",
      });
    }
    if (!userIdentity) {
      return res.send({
        status: 401,
        message: "未登录，无法删除卡片",
      });
    }

    // 2. 执行删除卡片记录
    const deleteSql = "DELETE FROM cards WHERE card_id = ?";
    db.query(deleteSql, [card_id], (err, result) => {
      if (err) {
        return res.send({
          status: 500,
          message: "数据库删除失败",
          error: err,
        });
      }
      if (result.affectedRows === 0) {
        return res.send({
          status: 404,
          message: "卡片不存在",
        });
      }

      // 3. 删除服务器本地对应的图片文件
      deleteFile(image_url);
      deleteFile(back_image_url);

      // 4. 将该卡片所有用户的拥有关系记录标记为已删除（is_delete = 1）
      const updateRelationSql = "UPDATE user_cards SET is_delete = 1 WHERE card_id = ?";
      db.query(updateRelationSql, [card_id], (err) => {
        if (err) console.error("Failed to update user_cards relationships:", err);
        return res.send({
          status: 200,
          message: "删除成功",
        });
      });
    });
  });
};

// 获取当前用户的所有拥有卡片关系列表
exports.getUserCardList = (req, res) => {
  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法获取拥有卡片数据",
    });
  }

  const sql = "SELECT * FROM user_cards WHERE account = ?";
  db.query(sql, [userAccount], (err, result) => {
    if (err) {
      return res.send({
        status: 500,
        message: "数据库查询失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "获取用户卡片关系成功",
      data: result,
    });
  });
};

// 直接更新或新增卡片拥有数
exports.updateUserCard = (req, res) => {
  const { card_id, owned_count, reason, tagId, book_id } = req.body;
  if (!card_id || owned_count === undefined) {
    return res.send({
      status: 400,
      message: "缺少 card_id 或 owned_count 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法更新拥有卡片数据",
    });
  }

  // 辅助保存换出标签记录
  const saveExchangeTagRecord = (exCount, cardBookId) => {
    if (!tagId || exCount <= 0) return;
    // 查询卡片的 book_id（若前端未传）
    const getBookIdSql = cardBookId ? Promise.resolve(cardBookId) : new Promise((resolve) => {
      db.query("SELECT book_id FROM cards WHERE card_id = ?", [card_id], (err, rows) => {
        if (!err && rows.length > 0) resolve(rows[0].book_id);
        else resolve('');
      });
    });

    getBookIdSql.then((bId) => {
      const now = new Date();
      // 先查后更新，避免表缺少唯一索引时产生重复记录
      const checkSql = "SELECT id FROM exchange_card_tags WHERE account = ? AND tagId = ? AND card_id = ?";
      db.query(checkSql, [userAccount, tagId, card_id], (checkErr, checkRows) => {
        if (checkErr) {
          console.error("查询 exchange_card_tags 失败:", checkErr);
          return;
        }
        if (checkRows && checkRows.length > 0) {
          const updateSql = "UPDATE exchange_card_tags SET exchange_count = ?, create_time = ? WHERE id = ?";
          db.query(updateSql, [exCount, now, checkRows[0].id], (err) => {
            if (err) console.error("更新 exchange_card_tags 失败:", err);
          });
        } else {
          const insertSql = "INSERT INTO exchange_card_tags (tagId, account, book_id, card_id, exchange_count, create_time) VALUES (?, ?, ?, ?, ?, ?)";
          db.query(insertSql, [tagId, userAccount, bId || '', card_id, exCount, now], (err) => {
            if (err) console.error("写入 exchange_card_tags 失败:", err);
          });
        }
      });
    });
  };

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const old_owned_count = results[0].owned_count || 0;
      const current_un_want = results[0].un_want || 0;
      const current_already_changed = results[0].already_changed || 0;
      let new_un_want = current_un_want;
      let new_already_changed = current_already_changed;
      let exDiff = 0;
      if (owned_count < old_owned_count) {
        const diff = old_owned_count - owned_count;
        if (reason === 'correction') {
          const res_un_want = current_un_want - diff;
          new_un_want = (owned_count > 0 && res_un_want < 1) ? 1 : Math.max(0, res_un_want);
          new_already_changed = current_already_changed;
        } else {
          new_un_want = Math.max(0, current_un_want - diff);
          new_already_changed = current_already_changed + diff;
          exDiff = diff;
        }
      }
      const updateSql = "UPDATE user_cards SET owned_count = ?, un_want = ?, already_changed = ?, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [owned_count, new_un_want, new_already_changed, now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        if (exDiff > 0) {
          saveExchangeTagRecord(exDiff, book_id);
        }
        return res.send({
          status: 200,
          message: "更新卡片拥有数量成功",
        });
      });
    } else {
      const insertSql = "INSERT INTO user_cards (account, card_id, owned_count, un_want, already_changed, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)";
      db.query(insertSql, [userAccount, card_id, owned_count, now, now], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "新增卡片拥有关系成功",
        });
      });
    }
  });
};

// 点亮卡片
exports.litCard = (req, res) => {
  const { card_id } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法点亮卡片",
    });
  }

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      if (results[0].owned_count > 0) {
        return res.send({
          status: 200,
          message: "卡片已点亮",
        });
      }
      const updateSql = "UPDATE user_cards SET owned_count = 1, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "点亮卡片成功",
        });
      });
    } else {
      const insertSql = "INSERT INTO user_cards (account, card_id, owned_count, created_at, updated_at) VALUES (?, ?, 1, ?, ?)";
      db.query(insertSql, [userAccount, card_id, now, now], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "点亮卡片成功",
        });
      });
    }
  });
};

// 取消点亮卡片
exports.unlitCard = (req, res) => {
  const { card_id, reason, tagId, book_id } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法取消点亮卡片",
    });
  }

  const saveExchangeTagRecord = (exCount, cardBookId) => {
    if (!tagId || exCount <= 0) return;
    const getBookIdSql = cardBookId ? Promise.resolve(cardBookId) : new Promise((resolve) => {
      db.query("SELECT book_id FROM cards WHERE card_id = ?", [card_id], (err, rows) => {
        if (!err && rows.length > 0) resolve(rows[0].book_id);
        else resolve('');
      });
    });

    getBookIdSql.then((bId) => {
      const now = new Date();
      // 先查后更新，避免表缺少唯一索引时产生重复记录
      const checkSql = "SELECT id FROM exchange_card_tags WHERE account = ? AND tagId = ? AND card_id = ?";
      db.query(checkSql, [userAccount, tagId, card_id], (checkErr, checkRows) => {
        if (checkErr) {
          console.error("查询 exchange_card_tags 失败:", checkErr);
          return;
        }
        if (checkRows && checkRows.length > 0) {
          const updateSql = "UPDATE exchange_card_tags SET exchange_count = ?, create_time = ? WHERE id = ?";
          db.query(updateSql, [exCount, now, checkRows[0].id], (err) => {
            if (err) console.error("更新 exchange_card_tags 失败:", err);
          });
        } else {
          const insertSql = "INSERT INTO exchange_card_tags (tagId, account, book_id, card_id, exchange_count, create_time) VALUES (?, ?, ?, ?, ?, ?)";
          db.query(insertSql, [tagId, userAccount, bId || '', card_id, exCount, now], (err) => {
            if (err) console.error("写入 exchange_card_tags 失败:", err);
          });
        }
      });
    });
  };

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const old_owned_count = results[0].owned_count || 0;
      const current_un_want = results[0].un_want || 0;
      const current_already_changed = results[0].already_changed || 0;
      let new_un_want = current_un_want;
      let new_already_changed = current_already_changed;
      let exDiff = 0;
      if (0 < old_owned_count) {
        const diff = old_owned_count;
        const dec_un_want = Math.min(diff, current_un_want);
        new_un_want = current_un_want - dec_un_want;
        if (reason !== 'correction') {
          new_already_changed = current_already_changed + diff;
          exDiff = diff;
        }
      }
      const updateSql = "UPDATE user_cards SET owned_count = 0, un_want = ?, already_changed = ?, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [new_un_want, new_already_changed, now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        if (exDiff > 0) {
          saveExchangeTagRecord(exDiff, book_id);
        }
        return res.send({
          status: 200,
          message: "取消点亮成功",
        });
      });
    } else {
      return res.send({
        status: 200,
        message: "取消点亮成功",
      });
    }
  });
};

// 喜欢卡片
exports.likeCard = (req, res) => {
  const { card_id, count } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录",
    });
  }

  const targetCount = (count !== undefined && count !== null) ? parseInt(count, 10) : 1;

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const updateSql = "UPDATE user_cards SET is_liked = ?, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [targetCount, now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "喜欢卡片成功",
        });
      });
    } else {
      const insertSql = "INSERT INTO user_cards (account, card_id, is_liked, created_at, updated_at) VALUES (?, ?, ?, ?, ?)";
      db.query(insertSql, [userAccount, card_id, targetCount, now, now], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "喜欢卡片成功",
        });
      });
    }
  });
};

// 取消喜欢卡片
exports.unlikeCard = (req, res) => {
  const { card_id } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法取消喜欢卡片",
    });
  }

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const updateSql = "UPDATE user_cards SET is_liked = 0, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "取消喜欢成功",
        });
      });
    } else {
      return res.send({
        status: 200,
        message: "取消喜欢成功",
      });
    }
  });
};

// 标记为不想要
exports.unwantCard = (req, res) => {
  const { card_id, count } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法标记为不想要",
    });
  }

  const targetCount = (count !== undefined && count !== null) ? parseInt(count, 10) : 1;

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const updateSql = "UPDATE user_cards SET un_want = ?, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [targetCount, now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "标记为不想要成功",
        });
      });
    } else {
      const insertSql = "INSERT INTO user_cards (account, card_id, un_want, created_at, updated_at) VALUES (?, ?, ?, ?, ?)";
      db.query(insertSql, [userAccount, card_id, targetCount, now, now], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "标记为不想要成功",
        });
      });
    }
  });
};

// 取消不想要标记
exports.cancelUnwantCard = (req, res) => {
  const { card_id } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法取消不想要标记",
    });
  }

  const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
  db.query(checkSql, [userAccount, card_id], (err, results) => {
    if (err) return res.cc(err);
    const now = Date.now();
    if (results.length > 0) {
      const updateSql = "UPDATE user_cards SET un_want = 0, updated_at = ? WHERE account = ? AND card_id = ?";
      db.query(updateSql, [now, userAccount, card_id], (err, result) => {
        if (err) return res.cc(err);
        return res.send({
          status: 200,
          message: "取消不想要标记成功",
        });
      });
    } else {
      return res.send({
        status: 200,
        message: "取消不想要标记成功",
      });
    }
  });
};

// 保存文字识别历史导入记录
exports.saveImportHistory = (req, res) => {
  const { unite_bookid, historyList } = req.body;
  if (!unite_bookid) {
    return res.send({
      status: 400,
      message: "缺少 unite_bookid 参数",
    });
  }
  if (!historyList || !Array.isArray(historyList) || historyList.length === 0) {
    return res.send({
      status: 200,
      message: "没有需要保存的历史记录",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法保存历史导入记录",
    });
  }

  const now = Date.now();
  const values = historyList.map(item => [
    userAccount,
    unite_bookid,
    item.card_code,
    item.record_time,
    now
  ]);

  const sql = "INSERT IGNORE INTO user_text_import_history (account, unite_bookid, card_code, record_time, created_at) VALUES ?";
  db.query(sql, [values], (err, result) => {
    if (err) return res.cc(err);
    return res.send({
      status: 200,
      message: "保存导入历史成功",
    });
  });
};

// 获取已有的文字识别历史导入记录
exports.getImportHistory = (req, res) => {
  const { unite_bookid } = req.body;
  if (!unite_bookid) {
    return res.send({
      status: 400,
      message: "缺少 unite_bookid 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法获取导入历史记录",
    });
  }

  const sql = "SELECT card_code, record_time FROM user_text_import_history WHERE account = ? AND unite_bookid = ?";
  db.query(sql, [userAccount, unite_bookid], (err, results) => {
    if (err) return res.cc(err);
    return res.send({
      status: 200,
      message: "获取导入历史成功",
      data: results
    });
  });
};

// 清空当前用户的所有点亮记录、收换卡记录以及导入历史记录
exports.clearUserCards = (req, res) => {
  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法清空记录",
    });
  }

  // 1. 删除用户卡片拥有关系记录
  const sql1 = "DELETE FROM user_cards WHERE account = ?";
  db.query(sql1, [userAccount], (err, result) => {
    if (err) {
      return res.send({
        status: 500,
        message: "数据库操作失败(user_cards)",
        error: err,
      });
    }

    // 2. 删除文字识别导入历史记录
    const sql2 = "DELETE FROM user_text_import_history WHERE account = ?";
    db.query(sql2, [userAccount], (err, result) => {
      if (err) {
        return res.send({
          status: 500,
          message: "数据库操作失败(user_text_import_history)",
          error: err,
        });
      }

      // 3. 删除已换出小卡标签关联记录
      const sql3 = "DELETE FROM exchange_card_tags WHERE account = ?";
      db.query(sql3, [userAccount], () => {});

      return res.send({
        status: 200,
        message: "清空所有记录和导入历史成功",
      });
    });
  });
};

// 清空当前用户指定卡池的点亮记录、收换卡记录以及导入历史记录（支持传入逗号分隔的多个 book_id）
exports.clearUserCardsByBook = (req, res) => {
  const { book_id } = req.body;
  if (!book_id) {
    return res.send({
      status: 400,
      message: "缺少 book_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法清空记录",
    });
  }

  // 解析逗号分隔的多个 book_id
  const bookIds = String(book_id)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (bookIds.length === 0) {
    return res.send({
      status: 400,
      message: "book_id 参数无效",
    });
  }

  // 1. 查询这些卡池下的所有 card_id
  const bookPlaceholders = bookIds.map(() => '?').join(',');
  const cardIdSql = `SELECT card_id FROM cards WHERE book_id IN (${bookPlaceholders})`;
  db.query(cardIdSql, bookIds, (err, cardRows) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询卡片列表失败",
        error: err,
      });
    }

    const cardIds = cardRows.map(r => r.card_id);

    // 2. 删除 user_cards 中该用户这些卡池所有卡的记录
    const deleteUserCards = (callback) => {
      if (cardIds.length === 0) return callback(null);
      const placeholders = cardIds.map(() => '?').join(',');
      const sql = `DELETE FROM user_cards WHERE account = ? AND card_id IN (${placeholders})`;
      db.query(sql, [userAccount, ...cardIds], (err) => callback(err));
    };

    // 3. 删除 exchange_card_tags 中该用户这些卡池相关的打标记录
    const deleteExchangeCardTags = (callback) => {
      const parts = [];
      const params = [userAccount];
      if (bookIds.length > 0) {
        parts.push(`book_id IN (${bookPlaceholders})`);
        params.push(...bookIds);
      }
      if (cardIds.length > 0) {
        const cardPlaceholders = cardIds.map(() => '?').join(',');
        parts.push(`card_id IN (${cardPlaceholders})`);
        params.push(...cardIds);
      }
      const sql = `DELETE FROM exchange_card_tags WHERE account = ? AND (${parts.join(' OR ')})`;
      db.query(sql, params, (err) => callback(err));
    };

    // 4. 删除 user_text_import_history 中 unite_bookid 包含这些 book_id 的记录
    const deleteImportHistory = (callback) => {
      const conditions = [];
      const params = [userAccount];
      for (const bid of bookIds) {
        conditions.push(
          "unite_bookid = ?",
          "unite_bookid LIKE ?",
          "unite_bookid LIKE ?",
          "unite_bookid LIKE ?"
        );
        params.push(bid, `${bid},%`, `%,${bid},%`, `%,${bid}`);
      }
      const sql = `DELETE FROM user_text_import_history WHERE account = ? AND (${conditions.join(' OR ')})`;
      db.query(sql, params, (err) => callback(err));
    };

    deleteUserCards((err) => {
      if (err) {
        return res.send({
          status: 500,
          message: "清空卡片记录失败(user_cards)",
          error: err,
        });
      }
      deleteExchangeCardTags((err) => {
        if (err) {
          console.error("清空卡池 exchange_card_tags 失败:", err);
        }
        deleteImportHistory((err) => {
          if (err) {
            return res.send({
              status: 500,
              message: "清空导入历史失败(user_text_import_history)",
              error: err,
            });
          }
          return res.send({
            status: 200,
            message: `已清空卡池 ${bookIds.join(',')} 的所有记录`,
            clearedCards: cardIds.length,
          });
        });
      });
    });
  });
};

// 一键点亮：将指定卡池中用户未点亮的小卡设为已点亮（owned_count = 1），已点亮的保持不变
exports.lightAllCardsByBook = (req, res) => {
  const { book_id } = req.body;
  if (!book_id) {
    return res.send({
      status: 400,
      message: "缺少 book_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法点亮卡片",
    });
  }

  // 解析逗号分隔的多个 book_id
  const bookIds = String(book_id)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (bookIds.length === 0) {
    return res.send({
      status: 400,
      message: "book_id 参数无效",
    });
  }

  // 1. 查询这些卡池下的所有 card_id
  const bookPlaceholders = bookIds.map(() => '?').join(',');
  const cardIdSql = `SELECT card_id FROM cards WHERE book_id IN (${bookPlaceholders})`;
  db.query(cardIdSql, bookIds, (err, cardRows) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询卡片列表失败",
        error: err,
      });
    }

    const cardIds = cardRows.map(r => r.card_id);
    if (cardIds.length === 0) {
      return res.send({
        status: 200,
        message: "指定卡池中没有小卡",
        litCount: 0,
      });
    }

    const now = Date.now();
    const cardPlaceholders = cardIds.map(() => '?').join(',');

    // 2. 将已有记录但 owned_count = 0 的设为 1（不影响 owned_count > 0 的记录）
    const updateSql = `UPDATE user_cards SET owned_count = 1, updated_at = ? WHERE account = ? AND owned_count = 0 AND card_id IN (${cardPlaceholders})`;
    db.query(updateSql, [now, userAccount, ...cardIds], (err, updateResult) => {
      if (err) {
        return res.send({
          status: 500,
          message: "点亮卡片失败",
          error: err,
        });
      }

      const updatedCount = updateResult.affectedRows || 0;

      // 3. 查询用户在这些卡中已有记录的 card_id（用于排除已有点亮记录的）
      const existSql = `SELECT card_id FROM user_cards WHERE account = ? AND card_id IN (${cardPlaceholders})`;
      db.query(existSql, [userAccount, ...cardIds], (err, existRows) => {
        if (err) {
          return res.send({
            status: 500,
            message: "查询已有记录失败",
            error: err,
          });
        }

        const existCardIds = new Set(existRows.map(r => r.card_id));
        // 找出还没有 user_cards 记录的 card_id
        const missingCardIds = cardIds.filter(id => !existCardIds.has(id));

        if (missingCardIds.length === 0) {
          return res.send({
            status: 200,
            message: "一键点亮成功",
            litCount: updatedCount,
          });
        }

        // 4. 批量插入缺失的记录，owned_count = 1
        const insertValues = missingCardIds.map(() => '(?, ?, 1, ?, ?)').join(', ');
        const insertParams = [];
        for (const cid of missingCardIds) {
          insertParams.push(userAccount, cid, now, now);
        }
        const insertSql = `INSERT INTO user_cards (account, card_id, owned_count, created_at, updated_at) VALUES ${insertValues}`;
        db.query(insertSql, insertParams, (err, insertResult) => {
          if (err) {
            return res.send({
              status: 500,
              message: "点亮卡片失败(插入记录)",
              error: err,
            });
          }

          const insertedCount = insertResult.affectedRows || 0;
          return res.send({
            status: 200,
            message: "一键点亮成功",
            litCount: updatedCount + insertedCount,
          });
        });
      });
    });
  });
};

// 一键点亮：将指定分组中用户未点亮的小卡设为已点亮（owned_count = 1），已点亮的保持不变
exports.lightAllCardsBySeries = (req, res) => {
  const { series_id } = req.body;
  if (!series_id) {
    return res.send({
      status: 400,
      message: "缺少 series_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法点亮卡片",
    });
  }

  // 1. 查询该分组下的所有 card_id
  const cardIdSql = `SELECT card_id FROM cards WHERE series_id = ?`;
  db.query(cardIdSql, [series_id], (err, cardRows) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询卡片列表失败",
        error: err,
      });
    }

    const cardIds = cardRows.map(r => r.card_id);
    if (cardIds.length === 0) {
      return res.send({
        status: 200,
        message: "指定分组中没有小卡",
        litCount: 0,
      });
    }

    const now = Date.now();
    const cardPlaceholders = cardIds.map(() => '?').join(',');

    // 2. 将已有记录但 owned_count = 0 的设为 1（不影响 owned_count > 0 的记录）
    const updateSql = `UPDATE user_cards SET owned_count = 1, updated_at = ? WHERE account = ? AND owned_count = 0 AND card_id IN (${cardPlaceholders})`;
    db.query(updateSql, [now, userAccount, ...cardIds], (err, updateResult) => {
      if (err) {
        return res.send({
          status: 500,
          message: "点亮卡片失败",
          error: err,
        });
      }

      const updatedCount = updateResult.affectedRows || 0;

      // 3. 查询用户在这些卡中已有记录的 card_id（用于排除已有点亮记录的）
      const existSql = `SELECT card_id FROM user_cards WHERE account = ? AND card_id IN (${cardPlaceholders})`;
      db.query(existSql, [userAccount, ...cardIds], (err, existRows) => {
        if (err) {
          return res.send({
            status: 500,
            message: "查询已有记录失败",
            error: err,
          });
        }

        const existCardIds = new Set(existRows.map(r => r.card_id));
        // 找出还没有 user_cards 记录的 card_id
        const missingCardIds = cardIds.filter(id => !existCardIds.has(id));

        if (missingCardIds.length === 0) {
          return res.send({
            status: 200,
            message: "一键点亮成功",
            litCount: updatedCount,
          });
        }

        // 4. 批量插入缺失的记录，owned_count = 1
        const insertValues = missingCardIds.map(() => '(?, ?, 1, ?, ?)').join(', ');
        const insertParams = [];
        for (const cid of missingCardIds) {
          insertParams.push(userAccount, cid, now, now);
        }
        const insertSql = `INSERT INTO user_cards (account, card_id, owned_count, created_at, updated_at) VALUES ${insertValues}`;
        db.query(insertSql, insertParams, (err, insertResult) => {
          if (err) {
            return res.send({
              status: 500,
              message: "点亮卡片失败(插入记录)",
              error: err,
            });
          }

          const insertedCount = insertResult.affectedRows || 0;
          return res.send({
            status: 200,
            message: "一键点亮成功",
            litCount: updatedCount + insertedCount,
          });
        });
      });
    });
  });
};

// 清空当前用户指定分组的点亮记录、收换卡记录（传入 series_id）
exports.clearUserCardsBySeries = (req, res) => {
  const { series_id } = req.body;
  if (!series_id) {
    return res.send({
      status: 400,
      message: "缺少 series_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法清空记录",
    });
  }

  // 1. 查询该分组下的所有 card_id
  const cardIdSql = `SELECT card_id FROM cards WHERE series_id = ?`;
  db.query(cardIdSql, [series_id], (err, cardRows) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询卡片列表失败",
        error: err,
      });
    }

    const cardIds = cardRows.map(r => r.card_id);

    // 2. 删除 user_cards 中该用户这些卡的记录
    const deleteUserCards = (callback) => {
      if (cardIds.length === 0) return callback(null);
      const placeholders = cardIds.map(() => '?').join(',');
      const sql = `DELETE FROM user_cards WHERE account = ? AND card_id IN (${placeholders})`;
      db.query(sql, [userAccount, ...cardIds], (err) => callback(err));
    };

    // 3. 删除 exchange_card_tags 中该用户这些卡相关的打标记录
    const deleteExchangeCardTags = (callback) => {
      if (cardIds.length === 0) return callback(null);
      const cardPlaceholders = cardIds.map(() => '?').join(',');
      const sql = `DELETE FROM exchange_card_tags WHERE account = ? AND card_id IN (${cardPlaceholders})`;
      db.query(sql, [userAccount, ...cardIds], (err) => callback(err));
    };

    deleteUserCards((err) => {
      if (err) {
        return res.send({
          status: 500,
          message: "清空分组记录失败(user_cards)",
          error: err,
        });
      }
      deleteExchangeCardTags((err) => {
        if (err) {
          console.error("清空分组 exchange_card_tags 失败:", err);
        }
        return res.send({
          status: 200,
          message: `已清空分组 ${series_id} 的所有记录`,
          clearedCards: cardIds.length,
        });
      });
    });
  });
};

// ===== 标签 (Tags) 规范接口实现 =====

// ===== 标签 (Tags) 规范接口实现 =====

// 辅助函数：处理逗号分隔的 book_id 逻辑
function parseBookIds(book_id) {
  if (!book_id) return [];
  return String(book_id)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// 1. 创建标签（接收 book_id，如果包含多个则保存第一个或处理；支持 color 和 is_universal 字段）
exports.createTag = (req, res) => {
  const { tagName, book_id, color, is_universal } = req.body;
  if (!tagName || !tagName.trim()) {
    return res.send({
      status: 400,
      message: "标签名称不能为空",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法创建标签",
    });
  }

  const presets = [
    'magenta',
    'red',
    'volcano',
    'orange',
    'gold',
    'lime',
    'green',
    'cyan',
    'blue',
    'geekblue',
    'purple',
  ];

  let tagColor = color;
  if (!tagColor || !tagColor.trim()) {
    tagColor = presets[Math.floor(Math.random() * presets.length)];
  } else {
    tagColor = tagColor.trim();
  }

  const tagId = `${userAccount}_${Date.now()}`;
  const now = new Date();
  const bookIdVal = book_id ? String(book_id).trim() : null;
  const isUniversalVal = is_universal ? 1 : 0;

  const sql = "INSERT INTO tags (tagId, tagName, color, create_account, book_id, create_time, is_universal) VALUES (?, ?, ?, ?, ?, ?, ?)";
  db.query(sql, [tagId, tagName.trim(), tagColor, userAccount, bookIdVal, now, isUniversalVal], (err, result) => {
    if (err) {
      return res.send({
        status: 500,
        message: "创建标签失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "创建标签成功",
      data: {
        tagId,
        tagName: tagName.trim(),
        color: tagColor,
        create_account: userAccount,
        book_id: bookIdVal,
        create_time: now,
        is_universal: isUniversalVal,
      },
    });
  });
};

// 2. 获取当前用户标签列表（可根据 book_id 过滤，支持逗号分隔多个 book_id，包含已换出卡片总张数统计，包含通用标签）
exports.getTagList = (req, res) => {
  const { book_id } = req.body;
  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法获取标签列表",
    });
  }

  const bookIds = parseBookIds(book_id);
  let bookFilterSql = "";
  const queryParams = [userAccount, userAccount];

  if (bookIds.length === 1) {
    bookFilterSql = " AND (t.is_universal = 1 OR t.book_id = ? OR FIND_IN_SET(?, t.book_id) > 0)";
    queryParams.push(bookIds[0], bookIds[0]);
  } else if (bookIds.length > 1) {
    const conditions = bookIds.map(() => "(t.book_id = ? OR FIND_IN_SET(?, t.book_id) > 0)").join(" OR ");
    bookFilterSql = ` AND (t.is_universal = 1 OR ${conditions})`;
    bookIds.forEach((bId) => queryParams.push(bId, bId));
  }

  const sql = `
    SELECT 
      t.tagId, 
      t.tagName, 
      t.color,
      t.create_account, 
      t.book_id,
      t.create_time,
      t.is_universal,
      COALESCE(SUM(ect.exchange_count), 0) AS total_exchange_count,
      COUNT(DISTINCT ect.card_id) AS total_card_types
    FROM tags t
    LEFT JOIN exchange_card_tags ect ON t.tagId = ect.tagId AND ect.account = ?
    WHERE t.create_account = ?${bookFilterSql}
    GROUP BY t.tagId, t.tagName, t.color, t.create_account, t.book_id, t.create_time, t.is_universal
    ORDER BY t.create_time DESC
  `;

  db.query(sql, queryParams, (err, results) => {
    if (err) {
      return res.send({
        status: 500,
        message: "获取标签列表失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "获取标签列表成功",
      data: results,
    });
  });
};

// 3. 修改标签名称、颜色与通用标志 (使用 tagId 操作)
exports.updateTag = (req, res) => {
  const { tagId, tagName, color, is_universal, book_id } = req.body;
  if (!tagId || !tagName || !tagName.trim()) {
    return res.send({
      status: 400,
      message: "缺少 tagId 或 tagName 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法更新标签",
    });
  }

  // 先查询原标签信息
  db.query("SELECT book_id, is_universal FROM tags WHERE tagId = ? AND create_account = ?", [tagId, userAccount], (findErr, findRows) => {
    if (findErr || findRows.length === 0) {
      return res.send({
        status: 404,
        message: "未找到对应的标签或无权限修改",
      });
    }

    const oldTag = findRows[0];
    const oldIsUniversal = oldTag.is_universal;
    const selectBookid = book_id;

    const updateFields = ["tagName = ?"];
    const queryParams = [tagName.trim()];

    if (color !== undefined) {
      updateFields.push("color = ?");
      queryParams.push(color ? color.trim() : null);
    }

    if (is_universal !== undefined) {
      updateFields.push("is_universal = ?");
      queryParams.push(is_universal ? 1 : 0);
    }

    if (book_id !== undefined) {
      updateFields.push("book_id = ?");
      queryParams.push(book_id ? book_id.trim() : null);
    }

    queryParams.push(tagId, userAccount);

    const sql = `UPDATE tags SET ${updateFields.join(", ")} WHERE tagId = ? AND create_account = ?`;
    db.query(sql, queryParams, (err, result) => {
      if (err) {
        return res.send({
          status: 500,
          message: "更新标签失败",
          error: err,
        });
      }
      if (result.affectedRows === 0) {
        return res.send({
          status: 404,
          message: "未找到对应的标签或无权限修改",
        });
      }

      // 如果由通用标签 (is_universal = 1) 改为了私有标签 (is_universal = 0)，
      // 除了传入的选中卡池，清理其他卡池下该标签的关联记录
      if (oldIsUniversal === 1 && is_universal === 0) {
        // selectBookid 可能是单个 book_id，也可能是逗号分隔的多个 book_id (如: "book_1,book_2")
        const selectBookIds = String(selectBookid)
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);

        if (selectBookIds.length > 0) {
          const inPlaceholders = selectBookIds.map(() => "?").join(",");
          const findBooksSql = `SELECT book_id FROM unite_books WHERE unite_bookid IN (${inPlaceholders}) UNION SELECT book_id FROM books WHERE unite_bookid IN (${inPlaceholders})`;
          const queryParams = [...selectBookIds, ...selectBookIds];

          db.query(findBooksSql, queryParams, (bErr, bRows) => {
            let validBookIds = [...selectBookIds];
            if (!bErr && bRows && bRows.length > 0) {
              const ids = bRows.map((r) => r.book_id).filter(Boolean);
              if (ids.length > 0) {
                validBookIds = Array.from(new Set([...validBookIds, ...ids]));
              }
            }

            const placeholders = validBookIds.map(() => "?").join(",");
            const cleanSql = `DELETE FROM exchange_card_tags WHERE tagId = ? AND account = ? AND book_id NOT IN (${placeholders})`;
            db.query(cleanSql, [tagId, userAccount, ...validBookIds], (cleanErr) => {
              if (cleanErr) {
                console.error("清理跨卡池标签关联失败:", cleanErr);
              }
            });
          });
        }
      }

      return res.send({
        status: 200,
        message: "修改标签成功",
      });
    });
  });
};

// 4. 删除标签 (使用 tagId 操作，接收可选的 book_id 区分创建归属卡池与非归属卡池)
exports.deleteTag = (req, res) => {
  const { tagId, book_id } = req.body;
  if (!tagId) {
    return res.send({
      status: 400,
      message: "缺少 tagId 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法删除标签",
    });
  }

  // 先查询标签详情
  const queryTagSql = "SELECT * FROM tags WHERE tagId = ? AND create_account = ?";
  db.query(queryTagSql, [tagId, userAccount], (findErr, findRows) => {
    if (findErr) {
      return res.send({
        status: 500,
        message: "查询标签失败",
        error: findErr,
      });
    }

    if (!findRows || findRows.length === 0) {
      return res.send({
        status: 404,
        message: "未找到对应的标签或无权限删除",
      });
    }

    const tag = findRows[0];
    const creatorBookId = tag.book_id;
    const currentBookId = book_id ? String(book_id).trim() : "";

    // 判断是否在创建归属卡池进行删除
    let isCreatorPool = true;
    if (currentBookId && creatorBookId) {
      const creatorIds = parseBookIds(creatorBookId);
      const currentIds = parseBookIds(currentBookId);
      const hasOverlap = creatorIds.some((id) => currentIds.includes(id)) || (creatorBookId === currentBookId);
      if (!hasOverlap) {
        isCreatorPool = false;
      }
    }

    if (!isCreatorPool) {
      // 非创建归属卡池：只清理当前合集卡池（包含其下所有细分卡池）与该标签在 exchange_card_tags 中的关联记录
      const currentIds = parseBookIds(currentBookId);
      const inPlaceholders = currentIds.map(() => "?").join(",");
      const findBooksSql = `SELECT book_id FROM unite_book WHERE unite_bookid IN (${inPlaceholders}) UNION SELECT book_id FROM books WHERE unite_bookid IN (${inPlaceholders}) OR book_id IN (${inPlaceholders})`;
      const queryParams = [...currentIds, ...currentIds];

      db.query(findBooksSql, queryParams, (bErr, bRows) => {
        let validBookIds = [...currentIds];
        if (!bErr && bRows && bRows.length > 0) {
          const ids = bRows.map((r) => r.book_id).filter(Boolean);
          if (ids.length > 0) {
            validBookIds = Array.from(new Set([...validBookIds, ...ids]));
          }
        }

        const placeholders = validBookIds.map(() => "?").join(",");
        const cleanSql = `DELETE FROM exchange_card_tags WHERE tagId = ? AND account = ? AND (book_id IN (${placeholders}) OR card_id IN (SELECT card_id FROM cards WHERE book_id IN (${placeholders})))`;
        db.query(cleanSql, [tagId, userAccount, ...validBookIds, ...validBookIds], (cleanErr) => {
          if (cleanErr) {
            return res.send({
              status: 500,
              message: "移除当前卡池标签关联失败",
              error: cleanErr,
            });
          }
          return res.send({
            status: 200,
            message: "已移除当前卡池的标签关联，小卡已移至未打标",
          });
        });
      });
    } else {
      // 创建归属卡池：彻底删除标签并清理所有卡池关联
      const deleteTagSql = "DELETE FROM tags WHERE tagId = ? AND create_account = ?";
      db.query(deleteTagSql, [tagId, userAccount], (err, result) => {
        if (err) {
          return res.send({
            status: 500,
            message: "删除标签失败",
            error: err,
          });
        }

        // 清理 exchange_card_tags 关联关系
        const deleteRelationSql = "DELETE FROM exchange_card_tags WHERE tagId = ? AND account = ?";
        db.query(deleteRelationSql, [tagId, userAccount], (delRelErr) => {
          if (delRelErr) {
            console.error("清理 exchange_card_tags 关联失败:", delRelErr);
          }
          return res.send({
            status: 200,
            message: "删除标签成功",
          });
        });
      });
    }
  });
};

// 5. 获取换出卡片的标签关联列表（可根据 book_id 过滤，支持逗号分隔多个 book_id）
exports.getExchangeCardTags = (req, res) => {
  const { book_id } = req.body;
  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法获取换出卡片标签关联",
    });
  }

  const bookIds = parseBookIds(book_id);
  let sql = "SELECT * FROM exchange_card_tags WHERE account = ?";
  const queryParams = [userAccount];

  if (bookIds.length === 1) {
    sql += " AND book_id = ?";
    queryParams.push(bookIds[0]);
  } else if (bookIds.length > 1) {
    const placeholders = bookIds.map(() => "?").join(",");
    sql += ` AND book_id IN (${placeholders})`;
    queryParams.push(...bookIds);
  }

  db.query(sql, queryParams, (err, results) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询换出卡片标签关联失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "查询换出卡片标签关联成功",
      data: results,
    });
  });
};

// 6. 重新分配/更新某张小卡的标签打标记录 (tagAllocations: [{ tagId, exchange_count }])
exports.updateCardTags = async (req, res) => {
  const { card_id, book_id, tagAllocations } = req.body;
  if (!card_id) {
    return res.send({
      status: 400,
      message: "缺少 card_id 参数",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法更新卡片标签关联",
    });
  }

  try {
    // 先获取卡片的 book_id
    const bId = book_id || await new Promise((resolve) => {
      db.query("SELECT book_id FROM cards WHERE card_id = ?", [card_id], (err, rows) => {
        if (!err && rows.length > 0) resolve(rows[0].book_id);
        else resolve('');
      });
    });

    // 过滤出 exchange_count > 0 的有效分配
    const validAllocations = Array.isArray(tagAllocations)
      ? tagAllocations.filter((item) => item.tagId && Number(item.exchange_count) > 0)
      : [];

    // 使用事务包裹 DELETE + INSERT，防止并发导致重复数据
    db.getConnection((connErr, connection) => {
      if (connErr) {
        return res.send({
          status: 500,
          message: "获取数据库连接失败",
          error: connErr,
        });
      }

      connection.beginTransaction((txErr) => {
        if (txErr) {
          connection.release();
          return res.send({
            status: 500,
            message: "开始事务失败",
            error: txErr,
          });
        }

        // 1. 删除该用户对该卡片原有的所有标签关联
        const deleteSql = "DELETE FROM exchange_card_tags WHERE account = ? AND card_id = ?";
        connection.query(deleteSql, [userAccount, card_id], (deleteErr) => {
          if (deleteErr) {
            return connection.rollback(() => {
              connection.release();
              res.send({
                status: 500,
                message: "清除旧标签关联失败",
                error: deleteErr,
              });
            });
          }

          if (validAllocations.length === 0) {
            // 没有新分配，提交事务（仅删除）
            return connection.commit((commitErr) => {
              if (commitErr) {
                return connection.rollback(() => {
                  connection.release();
                  res.send({
                    status: 500,
                    message: "提交事务失败",
                    error: commitErr,
                  });
                });
              }
              connection.release();
              res.send({
                status: 200,
                message: "更新卡片标签成功（已清空标签）",
              });
            });
          }

          // 2. 插入新的标签关联
          const now = new Date();
          const insertSql = "INSERT INTO exchange_card_tags (tagId, account, book_id, card_id, exchange_count, create_time) VALUES ?";
          const values = validAllocations.map((item) => [
            item.tagId,
            userAccount,
            bId || '',
            card_id,
            Number(item.exchange_count),
            now,
          ]);

          connection.query(insertSql, [values], (insertErr) => {
            if (insertErr) {
              return connection.rollback(() => {
                connection.release();
                res.send({
                  status: 500,
                  message: "写入新标签关联失败",
                  error: insertErr,
                });
              });
            }

            // 提交事务
            connection.commit((commitErr) => {
              if (commitErr) {
                return connection.rollback(() => {
                  connection.release();
                  res.send({
                    status: 500,
                    message: "提交事务失败",
                    error: commitErr,
                  });
                });
              }
              connection.release();
              res.send({
                status: 200,
                message: "更新卡片标签成功",
              });
            });
          });
        });
      });
    });
  } catch (err) {
    console.error("更新卡片标签失败:", err);
    return res.send({
      status: 500,
      message: "更新卡片标签失败",
      error: err,
    });
  }
};

// 7. 更新已换出小卡数量（支持在全部、未打标、特定标签下进行数量修正）
exports.updateAlreadyChangedCards = async (req, res) => {
  const { book_id, tagId, updates } = req.body;
  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法更新已换出小卡数据",
    });
  }

  if (!Array.isArray(updates) || updates.length === 0) {
    return res.send({
      status: 200,
      message: "没有需要更新的已换出卡片",
    });
  }

  const isSpecificTag = tagId && tagId !== "ALL" && tagId !== "UNTAGGED";
  const now = Date.now();
  const nowDate = new Date();

  try {
    const promises = updates.map((item) => {
      const card_id = item.card_id;
      const diff = Number(item.diff) || 0;
      const targetCount = Math.max(0, Number(item.targetCount) || 0);
      const cardBookId = item.book_id || book_id || "";

      if (!card_id || diff === 0) return Promise.resolve();

      return new Promise((resolve, reject) => {
        // 1. 先更新 user_cards 中的 already_changed 总数
        const checkUserCardSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
        db.query(checkUserCardSql, [userAccount, card_id], (uErr, uRows) => {
          if (uErr) return reject(uErr);

          const updateUserCards = new Promise((resUc, rejUc) => {
            if (uRows && uRows.length > 0) {
              const currentAlready = uRows[0].already_changed || 0;
              const currentOwned = uRows[0].owned_count || 0;
              const newAlready = Math.max(0, currentAlready + diff);
              const actualDeduction = currentAlready - newAlready;
              const newOwned = actualDeduction > 0 ? currentOwned + actualDeduction : currentOwned;
              const updateSql = "UPDATE user_cards SET already_changed = ?, owned_count = ?, updated_at = ? WHERE account = ? AND card_id = ?";
              db.query(updateSql, [newAlready, newOwned, now, userAccount, card_id], (err) => {
                if (err) return rejUc(err);
                resUc();
              });
            } else {
              if (diff > 0) {
                const insertSql = "INSERT INTO user_cards (account, card_id, owned_count, is_liked, un_want, already_changed, created_at, updated_at) VALUES (?, ?, 0, 0, 0, ?, ?, ?)";
                db.query(insertSql, [userAccount, card_id, diff, now, now], (err) => {
                  if (err) return rejUc(err);
                  resUc();
                });
              } else {
                resUc();
              }
            }
          });

          updateUserCards
            .then(() => {
              // 2. 如果是具体自定义标签，同步更新 exchange_card_tags 表
              if (isSpecificTag) {
                  if (targetCount > 0) {
                    // 先查后更新，避免表缺少唯一索引时 ON DUPLICATE KEY UPDATE 失效导致重复记录
                    const doUpsert = (bId) => {
                      const checkSql = "SELECT id FROM exchange_card_tags WHERE account = ? AND tagId = ? AND card_id = ?";
                      db.query(checkSql, [userAccount, tagId, card_id], (checkErr, checkRows) => {
                        if (checkErr) return reject(checkErr);
                        if (checkRows && checkRows.length > 0) {
                          // 已存在，更新 exchange_count
                          const updateSql = "UPDATE exchange_card_tags SET exchange_count = ?, create_time = ? WHERE id = ?";
                          db.query(updateSql, [targetCount, nowDate, checkRows[0].id], (err) => {
                            if (err) return reject(err);
                            resolve();
                          });
                        } else {
                          // 不存在，插入新记录
                          const insertSql = "INSERT INTO exchange_card_tags (tagId, account, book_id, card_id, exchange_count, create_time) VALUES (?, ?, ?, ?, ?, ?)";
                          db.query(insertSql, [tagId, userAccount, bId || "", card_id, targetCount, nowDate], (err) => {
                            if (err) return reject(err);
                            resolve();
                          });
                        }
                      });
                    };

                    if (cardBookId) {
                      doUpsert(cardBookId);
                    } else {
                      db.query("SELECT book_id FROM cards WHERE card_id = ?", [card_id], (err, cRows) => {
                        const bId = (!err && cRows && cRows.length > 0) ? cRows[0].book_id : "";
                        doUpsert(bId);
                      });
                    }
                  } else {
                    // targetCount <= 0，删除该标签记录
                    const deleteTagSql = "DELETE FROM exchange_card_tags WHERE account = ? AND tagId = ? AND card_id = ?";
                    db.query(deleteTagSql, [userAccount, tagId, card_id], (err) => {
                      if (err) return reject(err);
                      resolve();
                    });
                  }
              } else {
                resolve();
              }
            })
            .catch(reject);
        });
      });
    });

    await Promise.all(promises);
    return res.send({
      status: 200,
      message: "更新已换出小卡数量成功",
    });
  } catch (err) {
    console.error("更新已换出小卡数量失败:", err);
    return res.send({
      status: 500,
      message: "更新已换出小卡数量失败",
      error: err,
    });
  }
};

// 批量更新卡片价格描述
exports.updateCardPrice = (req, res) => {
  const { prices } = req.body; // 格式：[{ card_id: 'xxx', price_desc: 'xxx' }]
  if (!prices || !Array.isArray(prices)) {
    return res.send({
      status: 400,
      message: "缺少 prices 参数或格式不正确",
    });
  }

  const userAccount = getAccountFromRequest(req);
  if (!userAccount) {
    return res.send({
      status: 401,
      message: "未登录，无法标记价格",
    });
  }

  const now = Date.now();
  const promises = prices.map((item) => {
    const { card_id, price_desc } = item;
    if (!card_id) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const checkSql = "SELECT * FROM user_cards WHERE account = ? AND card_id = ?";
      db.query(checkSql, [userAccount, card_id], (err, results) => {
        if (err) return reject(err);
        if (results.length > 0) {
          const updateSql = "UPDATE user_cards SET price_desc = ?, updated_at = ? WHERE account = ? AND card_id = ?";
          db.query(updateSql, [price_desc || null, now, userAccount, card_id], (err, result) => {
            if (err) return reject(err);
            resolve();
          });
        } else {
          const insertSql = "INSERT INTO user_cards (account, card_id, price_desc, created_at, updated_at) VALUES (?, ?, ?, ?, ?)";
          db.query(insertSql, [userAccount, card_id, price_desc || null, now, now], (err, result) => {
            if (err) return reject(err);
            resolve();
          });
        }
      });
    });
  });

  Promise.all(promises)
    .then(() => {
      res.send({
        status: 200,
        message: "更新小卡价格成功",
      });
    })
    .catch((err) => {
      console.error("更新小卡价格失败:", err);
      res.send({
        status: 500,
        message: "更新小卡价格失败",
        error: err,
      });
    });
};

// 查询 exchange_card_tags 表中的重复数据
exports.getDuplicateExchangeCardTags = (req, res) => {
  const sql = `
    SELECT account, tagId, card_id, COUNT(*) as duplicate_count, 
           GROUP_CONCAT(id ORDER BY id) as record_ids,
           GROUP_CONCAT(exchange_count ORDER BY id) as exchange_counts
    FROM exchange_card_tags
    GROUP BY account, tagId, card_id
    HAVING COUNT(*) > 1
    ORDER BY duplicate_count DESC
  `;
  db.query(sql, (err, results) => {
    if (err) {
      return res.send({
        status: 500,
        message: "查询重复数据失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "查询成功",
      data: results,
      total: results.length,
    });
  });
};

// 清理 exchange_card_tags 表中的重复数据（保留 id 最大的一条）
exports.deduplicateExchangeCardTags = (req, res) => {
  const deleteSql = `
    DELETE e1 FROM exchange_card_tags e1
    INNER JOIN exchange_card_tags e2 
    ON e1.account = e2.account AND e1.tagId = e2.tagId AND e1.card_id = e2.card_id
    AND e1.id < e2.id
  `;
  db.query(deleteSql, (err, result) => {
    if (err) {
      return res.send({
        status: 500,
        message: "去重失败",
        error: err,
      });
    }
    return res.send({
      status: 200,
      message: "去重成功",
      data: {
        deletedCount: result.affectedRows,
      },
    });
  });
};




