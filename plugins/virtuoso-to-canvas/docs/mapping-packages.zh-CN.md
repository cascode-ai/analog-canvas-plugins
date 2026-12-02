# 映射表指南

对陌生器件，先运行 `prepare SNAPSHOT --out DIRECTORY`。在输出的 `devices.json` 中按 `device` 找到库和 cell，逐个查看 `evidence` 中的实例。每项包含 `instanceId`、源 master 和 view、`symbolId`、引脚及连接的 `netId`。仅在 master 中出现的悬空引脚也列出，`netId` 为 `null`。

同名的实例属性和有效 CDF 参数可能有不同取值，分别见 `properties` 和 `effectiveCdfParameters`。其中 `units` 是源库给出的原始单位标识，缺失时单位未知。`simulationInfo` 按仿真器列出端子顺序、元件名和模型名，缺失时状态为 `unavailable`。如果这些证据不足以解释端子或参数，只查用户授权的本地库。核对 `catalog.json` 中转换器支持的目标引脚和参数后，编辑 `mappings.json`。保留未确认的规则为 `null`。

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

为 `nmos` 或 `pmos` 规则指定 `model` 后，默认只读取 `parameters` 中指定的存储属性。请填写已核实的 CDF 驱动字段。例如把 `fingers` 映射为 `nf`，实例保存了 `fingers` 才会写入 Canvas，显式保存的 `1` 也会写入。缺失的驱动字段留空，原始快照仍保留存储属性和 effective CDF 值。

如需用 effective CDF 补全缺失字段，设置 `"parameterSource": "effective-cdf"`。没有绑定 MOS 模型的规则默认采用这种补全方式，也可通过 `"parameterSource": "properties"` 指定只读取存储属性。

`nmos` 和 `pmos` 规则可以写 `model`，例如 `"model": "nch_lvt"`。该器件的所有实例都绑定到这个模型名，离线转换也会写入。不写 `model` 时不绑定，Canvas 报 `MISSING_MODEL_TARGET`，只影响网表。其他符号写 `model` 报 `INVALID_MODEL_MAPPING`；方框和逻辑门调用的子电路用 `externalName` 命名。

## 当前能转换的标准符号

在 `catalog` 的 `result.symbols` 或准备结果 `catalog.json` 的 `symbols` 中选择 `conversion: "supported"` 的条目，按其 `pins` 和 `mappingParameters` 填写目标名称。例如 `resistor` 的引脚为 `1` 和 `2`，阻值参数为 `value`。目录来自此版本锁定的 Canvas MCP。另支持 `{ "symbol": "generic-box" }`，使用原生外部子电路方框，无需填写引脚映射。方框规则也可以写 `externalName` 和 `externalSimulator`，含义与下面的逻辑门相同。

`buffer`、`inverter`、`nand-gate`、`nand-gate-3`、`nor-gate`、`nor-gate-3`、`d-flip-flop-q` 和 `delay-cell` 使用 Canvas 原生符号绘图，外部子电路按源 cell 名、源针名和 CDF 端序声明。例如：

```json
{
  "symbol": "buffer",
  "pins": { "INPUT": "A", "RESULT": "Y", "POWER": "VDD", "RETURN": "VSS" },
  "externalSimulator": "spectre"
}
```

源 master 的电源和地均已映射时显示 `supply-pins`，只有信号针时显示 `signal-pins`。每个实例须有完整 CDF 端序。各模拟器端序一致时可省略 `externalSimulator`，有冲突时用它指定采用哪一份 CDF。同一 master 共用一个外部声明。默认声明名称为源 cell 名。核实 PDK 实际调用的子电路名后，可用 `externalName` 指定。报告记录声明名称及其来源，PDK 的模型实现须另行提供。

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

按源器件的真实引脚名称填写。每个源引脚只出现一次，并选择映射或省略。省略端子不会短接其他引脚。使用 effective CDF 补全时，每个保留实例都需要在实例属性或 effective CDF 中提供映射的源参数。只读取存储属性时，缺失的驱动字段留空。

原始连接留在 `source.snapshot.json`，简化电路在 `filtered.snapshot.json`。`report.json` 中记录省略的实例、引脚、网络以及形式端口。只裁剪专用叶支线，保护共享主干；剩余连接仍验证。省略后的图不是完整源设计的电气等价表示。

`omitPins` 不同于显示配置里的隐藏 B：隐藏仅改变绘图，omit 会从目标电路移除该端子。

## 未知与省略

- `null` 或没有规则时，优先使用源符号的器件层轮廓和引脚坐标，保留每个引脚的网络。支持线、折线、矩形、多边形。轮廓或引脚位置不完整时，使用带原引脚名的通用方框。
- `{"omit": true}`：明确省略该类型的所有实例。不是只省略某一个实例；需逐实例例外时当前应先停止，不要误用类型级规则。
- 显式 `{"symbol":"generic-box"}` 总是使用通用方框。方框依据原引脚坐标推断边与排列。错误的显式规则会报错。源符号和方框均表示最多 128 个外部引脚，内部电路和仿真模型需另行提供。
- 同一 OA master 的所有实例共用一个外部子电路声明。名称依次取规则的 `externalName`、CDF 的 model 名、cell 名。CDF 给出多个不同 model 名，或两个 master 得出同一名称时，转换报 `EXTERNAL_NAME_CONFLICT`，需在规则里用 `externalSimulator` 或 `externalName` 指定。端序取恰好列出全部引脚的 CDF 端序，否则用 master 的引脚顺序，`representations` 的 `terminalOrderSource` 记录来源。用 `--model-library` 提供 PDK 标准单元网表即可绑定这些子电路。
- 同一端子有多个引脚图形时使用方框。方框按第一个图形摆放，各图形上的连线都接到这一个引脚，`mergedPinFigures` 列出这些端子。
- 原图本来悬空的方框引脚仍保留，未连接警告记录在 `validation.sourceUnconnectedBoxPins` 中，不阻止导出；不会自动添加“故意不连接”标记。其他 ERC 错误继续阻止导出。

`report.json` 的 `representations` 按保留的源实例列出 `instanceId`、原快照中的 `sourceSymbolId`、目标 `targetSymbolId`、表示方式 `kind` 和选择原因 `reason`。每个源图元的 `shapes` 条目给出 ID、层、类型、保留或省略及原因。源符号保留单层器件轮廓，文字和非器件层图元单独记录为省略。器件层出现不支持的轮廓、带宽线条、未展开嵌套图形或无法验证的变换时，该实例整体使用方框。`sourceSymbols` 和 `genericBoxes` 分别列出使用两种表示的源实例 ID。

## 保存、修改与复用

```bash
node dist/packages/cli/src/main.js save-mappings /tmp/design.snapshot.json --settings work/design-settings/mappings.json --dry-run
node dist/packages/cli/src/main.js save-mappings /tmp/design.snapshot.json --settings work/design-settings/mappings.json
node dist/packages/cli/src/main.js convert /tmp/design.snapshot.json --out work/design-result
```

`--dry-run` 只读校验，`result.changes` 按器件给出旧规则 `before` 和新规则 `after`。新增条目没有 `before`，已有的空规则显示为 `before: null`。同一库和 cell 的所有 view 共用规则，预检和保存都会核对每个实例。不兼容时可按 `device`、`instanceId` 和 `view` 定位。没有出现在快照中的条目只校验目标目录可验证的字段。

规则默认保存到本安装目录的 `personal/mappings.json`。替换同名规则需核对差异后加 `--replace`，其余已有规则会保留。保存后 `convert` 可直接用快照和映射表离线重放。 `null` 明确选择自动使用源符号或方框。

使用 `--mappings FILE` 可自行选择映射表位置。每个人默认独立维护，不会自动共享或上传。内置表不会被用户设置覆盖，更新程序也不应覆盖个人文件。旧版带 `entries/signature` 的审核包不是这种格式，可继续通过旧 `--package` 使用；新流程请重新 `prepare` 并填写可读映射。
