// 「自定义编码…」在下拉框里的哨兵值。
// GOVH（父）与 GovhBuildCalc（建造页）都要判断「当前是不是还没落到一颗具体星球」，
// 放独立模块避免两者互相 import 形成环。
export const CUSTOM_PLANET = '__custom__';
