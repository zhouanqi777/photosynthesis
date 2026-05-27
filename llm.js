/**
 * llm.js — 大模型调用封装模块
 * 暴露 window.LLM 供全局使用，后续功能可直接调用 LLM.queryPlantParams 等方法
 */
(function () {
  'use strict';

  var API_BASE = 'https://api.deepseek.com/chat/completions';
  var MODEL = 'deepseek-v4-pro';
  var DEFAULT_TIMEOUT = 300000;

  // 从 message 中提取 JSON（优先 content，其次 reasoning_content）
  function extractJson(msg) {
    var raw = (msg && msg.content && msg.content.trim()) || (msg && msg.reasoning_content && msg.reasoning_content.trim()) || '';
    if (!raw) return null;
    var m = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (m) return m[1].trim();
    // 尝试直接匹配 JSON 对象
    var idx = raw.indexOf('{');
    if (idx === -1) return null;
    // 从最后一个 } 截断（处理 reasoning 中有额外 JSON 片段的情况）
    var lastIdx = raw.lastIndexOf('}');
    if (lastIdx <= idx) return null;
    return raw.slice(idx, lastIdx + 1);
  }

  /**
   * 调用 deepseek-v4-pro 查询植物光合参数
   * @param {string} plantName - 植物名称（如"吊兰"）
   * @param {string} apiKey   - DeepSeek API Key
   * @returns {Promise<{rate:number, resp:number, color:string, disc:boolean}>}
   */
  function queryPlantParams(plantName, apiKey) {
    return new Promise(function (resolve, reject) {
      var timedOut = false;
      var timer = setTimeout(function () {
        timedOut = true;
        reject(new Error('请求超时，请检查网络后重试'));
      }, DEFAULT_TIMEOUT);

      var body = JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content:
              '你是一个植物生理学专家。用户会给你一种植物名称，请根据植物学知识估算该植物的光合作用相关参数。\n' +
              '直接输出 JSON，不要包含推理过程或任何其他文字。\n\n' +
              '输出格式：{"rate":0.85,"resp":0.9,"color":"#5aad4e","disc":true}\n\n' +
              '字段说明：\n' +
              '- rate: 光合速率系数（number），以菠菜为基准1.0。C3/C4植物一般0.4-1.5，沉水植物可偏低0.2-0.8。\n' +
              '- resp: 呼吸速率系数（number），以菠菜为基准1.0。一般0.3-1.2，革质叶/针叶偏低，速生草本偏高。\n' +
              '- color: 成熟叶片主色调的十六进制颜色（string），如"#3a9e5c"。\n' +
              '- disc: 是否适合叶圆片上浮实验（boolean）。要求叶片较薄、无蜡质层、可被注射器抽气排出细胞间隙气体。'
          },
          { role: 'user', content: '请查询植物：' + plantName }
        ],
        temperature: 0.3,
        max_tokens: 4096,
        stream: false
      });

      fetch(API_BASE, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey
        },
        body: body
      })
        .then(function (res) {
          if (!res.ok) {
            return res.text().then(function (t) {
              throw new Error('API 返回错误 (' + res.status + '): ' + (t || '').slice(0, 120));
            });
          }
          return res.json();
        })
        .then(function (data) {
          if (timedOut) return;
          clearTimeout(timer);

          var msg = data.choices && data.choices[0] && data.choices[0].message;
          if (!msg) throw new Error('API 返回数据格式异常');

          var jsonStr = extractJson(msg);
          if (!jsonStr) {
            console.log('[llm] raw message:', JSON.stringify(msg).slice(0, 500));
            throw new Error('API 返回中未找到 JSON，content 和 reasoning_content 均为空');
          }

          var parsed = JSON.parse(jsonStr);

          if (typeof parsed.rate !== 'number' || typeof parsed.resp !== 'number') {
            throw new Error('模型返回的参数不完整，缺少 rate/resp');
          }

          resolve({
            rate: Math.max(0.05, Math.min(3.0, parsed.rate)),
            resp: Math.max(0.05, Math.min(3.0, parsed.resp)),
            color: /^#[0-9a-fA-F]{6}$/.test(parsed.color) ? parsed.color : '#3a9e5c',
            disc: parsed.disc !== false
          });
        })
        .catch(function (err) {
          if (timedOut) return;
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  /**
   * 调用大模型生成指定变量的光合速率理论曲线数据
   * @param {string} varType   - 变量类型: lux/co2/temp/water/mineral/lc
   * @param {string} varName   - 变量中文名
   * @param {string} plantName - 植物名称
   * @param {object} baseParams - 固定参数 {rate, resp, lux, temp, co2, water, mineral, lc}
   * @param {string} apiKey    - DeepSeek API Key
   * @returns {Promise<{xData:[], netData:[], grossData:[], respData:[], nodes:[]}>}
   */
  function queryPhotoCurve(varType, varName, plantName, baseParams, apiKey) {
    return new Promise(function (resolve, reject) {
      var timedOut = false;
      var timer = setTimeout(function () {
        timedOut = true;
        reject(new Error('AI 请求超时，请检查网络后重试'));
      }, DEFAULT_TIMEOUT);

      var varDesc = {
        lux: '光照强度，范围 0~15000 lux，曲线特征：光补偿点后净光合速率先快速上升后趋于平缓达到光饱和点，极高光照可能出现光抑制略微下降',
        co2: 'CO₂浓度，范围 0%~1.0%（即 0~100 内部单位），曲线特征：CO₂补偿点后净光合速率上升，达到CO₂饱和点后趋于平缓',
        temp: '温度，范围 0~50°C，曲线特征：低温下光合极弱，随温度升高净光合速率先升后降呈单峰曲线，有最适温度（通常25-35°C），高温导致酶变性速率骤降',
        water: '水分供给，范围 0~100%，曲线特征：水分亏缺时光合速率很低，随水分增加先缓慢上升后加速升高，达到水分饱和点后趋于稳定',
        mineral: '无机盐浓度，范围 0~100%，曲线特征：低浓度时随浓度升高光合速率上升，有最适浓度范围，过高浓度产生盐害导致光合速率下降',
        lc: '光质，七种光质：白光/红光/蓝光/绿光/黄光/紫光/远红光，柱状对比，白光效率最高绿光最低'
      };

      var body = JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content:
              '你是一个植物生理学专家。根据真实植物生理学知识，生成光合速率随环境因子变化的曲线数据。\n' +
              '直接输出 JSON，不要包含推理过程或任何其他文字。\n\n' +
              '输出格式：\n' +
              '{\n' +
              '  "xLabel": "X轴标签",\n' +
              '  "xData": [0, 100, 200, ...],\n' +
              '  "netData": [-1.8, -1.2, 0.5, ...],\n' +
              '  "grossData": [0.1, 0.8, 2.0, ...],\n' +
              '  "respData": [1.9, 2.0, 1.5, ...],\n' +
              '  "nodes": [\n' +
              '    {"x": 1500, "y": 0, "name": "光补偿点", "detail": "1500 lux"},\n' +
              '    {"x": 8000, "y": 8.2, "name": "光饱和点", "detail": "8000 lux"}\n' +
              '  ]\n' +
              '}\n\n' +
              '要求：\n' +
              '1. xData 取 30~50 个采样点，均匀覆盖指定范围\n' +
              '2. netData = grossData - respData（净光合 = 总光合 - 呼吸）\n' +
              '3. 数值符合真实植物生理学规律（如 C3 植物最大净光合约 5~25 μmol/m²/s）\n' +
              '4. 呼吸速率在温度变化时遵循 Q10≈2 规律\n' +
              '5. nodes 标注 2~3 个关键节点（补偿点、饱和点、最适点等），包含节点名称和具体数值\n' +
              '6. 所有数值保留 2 位小数'
          },
          {
            role: 'user',
            content:
              '植物：' + plantName + '（光合系数 ' + baseParams.rate + '，呼吸系数 ' + baseParams.resp + '）\n' +
              '变量：' + varName + '\n' +
              '描述：' + (varDesc[varType] || varName) + '\n' +
              '固定参数：光照 ' + baseParams.lux + ' lux，温度 ' + baseParams.temp + '°C，CO₂ ' + (baseParams.co2/100).toFixed(2) + '%，水分 ' + baseParams.water + '%，无机盐 ' + baseParams.mineral + '%，光质 ' + baseParams.lc
          }
        ],
        temperature: 0.3,
        max_tokens: 32768,
        stream: false
      });

      fetch(API_BASE, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey
        },
        body: body
      })
        .then(function (res) {
          if (!res.ok) {
            return res.text().then(function (t) {
              throw new Error('API 返回错误 (' + res.status + '): ' + (t || '').slice(0, 120));
            });
          }
          return res.json();
        })
        .then(function (data) {
          if (timedOut) return;
          clearTimeout(timer);

          var msg = data.choices && data.choices[0] && data.choices[0].message;
          if (!msg) throw new Error('API 返回数据格式异常');

          var jsonStr = extractJson(msg);
          if (!jsonStr) {
            console.log('[llm] raw message:', JSON.stringify(msg).slice(0, 500));
            throw new Error('API 返回中未找到 JSON');
          }

          var parsed = JSON.parse(jsonStr);
          if (!parsed.xData || !parsed.netData || !parsed.grossData || !parsed.respData) {
            throw new Error('模型返回的曲线数据不完整');
          }

          resolve({
            xLabel: parsed.xLabel || varName,
            xData: parsed.xData,
            netData: parsed.netData,
            grossData: parsed.grossData,
            respData: parsed.respData,
            nodes: parsed.nodes || []
          });
        })
        .catch(function (err) {
          if (timedOut) return;
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  // 暴露到全局
  window.LLM = {
    queryPlantParams: queryPlantParams,
    queryPhotoCurve: queryPhotoCurve
  };
})();
