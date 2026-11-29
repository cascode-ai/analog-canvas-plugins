# 映射表指南

新流程只需编辑 `prepare` 生成的 `mappings.json`，再执行 `save-mappings`。不需要 candidateId、approve 或 reviewedBy。

## 文件格式

```json
{
  "version": 1,
  "devices": {
    "myPDK/nch": {
      "symbol": "nmos",
      "pins": { "D": "D", "G": "G", "S": "S", "B": "B" },
      "parameters": { "W": "w", "L": "l" }
    },
    "myPDK/unknown": null,
    "myPDK/unwanted": { "omit": true }
  }
}
```

`库名/cell名` 是器件分类键，与 view、实例参数值、模型证据无关。名称区分大小写。`pins`、`parameters` 左侧为源名称，右侧为目标名称；参数不进行表达式执行或单位转换；不是 SPICE 数值的取值（如设计变量 `Rload`）写成 Canvas 的表达式 `{Rload}`。未映射的参数不进入绘图结果，原快照不变。

## 当前能转换的标准符号

| symbol           | 目标引脚           | 目标参数            |
| ---------------- | ------------------ | ------------------- |
| `nmos`、`pmos`   | `D`、`G`、`S`、`B` | `w`、`l`、`nf`、`m` |
| `resistor`       | `1`、`2`           | `value`             |
| `capacitor`      | `1`、`2`           | `value`             |
| `current-source` | `+`、`-`           | `dc`                |
| `port`           | `P`                | 无                  |
| `voltage-source` | `+`、`-`           | `dc`（仅保存参数，不建立仿真绑定） |
| `pulse-voltage-source` | `+`、`-`      | 无，当前仅符号转换 |
| `ground` | `0` | 无，Canvas 的 0 号节点 |
| `voltage-controlled-switch` | `P`、`N`、`CP`、`CN` | 无，当前仅符号转换 |

以 `catalog` 命令或准备结果中的 `catalog.json` 为准。目标引脚和参数来自锁定的 Canvas MCP 生成的符号表（`canvas-symbols.json`）；Canvas 有某个符号不代表转换器已支持。另支持 `{ "symbol": "generic-box" }`，使用原生外部子电路方框，不需要填写引脚映射。

## 七引脚 MOS 简化示例

假设源引脚实际为 `D/G/S/B/ISO/PW/NW`，且用户决定不画额外三根引脚：

```json
{
  "symbol": "nmos",
  "pins": { "D": "D", "G": "G", "S": "S", "B": "B" },
  "omitPins": ["ISO", "PW", "NW"],
  "parameters": { "w": "w", "l": "l" }
}
```

必须根据真实引脚名称填写。每个源引脚必须映射或明确省略，不能重复或同时出现在两处；不能用省略来自动短接端子。参数映射必须能应用到每个保留实例。

原始连接留在 `source.snapshot.json`，简化电路在 `filtered.snapshot.json`。`report.json` 中记录省略的实例、引脚、网络以及形式端口。只裁剪专用叶支线，保护共享主干；剩余连接仍验证。省略后的图不是完整源设计的电气等价表示。

`omitPins` 不同于显示配置里的隐藏 B：隐藏仅改变绘图，omit 会从目标电路移除该端子。

## 未知与省略

- `null` 或没有规则时，优先使用源符号的器件层轮廓和引脚坐标，保留每个引脚的网络。支持线、折线、矩形、多边形。轮廓或引脚位置不完整时，使用带原引脚名的通用方框。
- `{"omit": true}`：明确省略该类型的所有实例。不是只省略某一个实例；需逐实例例外时当前应先停止，不要误用类型级规则。
- 显式 `{"symbol":"generic-box"}` 总是使用通用方框。方框依据原引脚坐标推断边与排列。错误的显式规则会报错。源符号和方框均表示最多 128 个外部引脚，内部电路和仿真模型需另行提供。
- 原图本来悬空的方框引脚仍保留，未连接警告记录在 `validation.sourceUnconnectedBoxPins` 中，不阻止导出；不会自动添加“故意不连接”标记。其他 ERC 错误继续阻止导出。

## 保存、修改与复用

```bash
node dist/packages/cli/src/main.js save-mappings /tmp/design.snapshot.json --settings work/design-settings/mappings.json
node dist/packages/cli/src/main.js convert /tmp/design.snapshot.json --out work/design-result
```

规则保存到本安装目录的 `personal/mappings.json`。已有同名规则变化时，命令给出新旧差异，检查后加 `--replace` 再保存；新增规则自动合并。没有出现在此次编辑文件中的个人规则会保留。`null` 明确选择自动使用源符号或方框。

使用 `--mappings FILE` 可自行选择映射表位置。每个人默认独立维护，不会自动共享或上传。内置表不会被用户设置覆盖，更新程序也不应覆盖个人文件。旧版带 `entries/signature` 的审核包不是这种格式，可继续通过旧 `--package` 使用；新流程请重新 `prepare` 并填写可读映射。
