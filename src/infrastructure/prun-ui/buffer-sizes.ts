import { userData } from '@src/store/user-data';

let matchers: [RegExp, number, number][] | null = null;

watch(userData, () => (matchers = null), { immediate: true, deep: true });

const defaultSize = [450, 300];

export function matchBufferSize(command: string): [number, number] | undefined {
  if (!matchers) {
    matchers = userData.settings.buffers
      .filter(x => !!x[0] && typeof x[1] === 'number' && typeof x[2] === 'number')
      .map(x => {
        // '*' 不是有效的正则表达式。
        const rule = x[0] === '*' ? '.*' : x[0];
        return [new RegExp(rule.toUpperCase()), x[1], x[2]];
      });
  }
  const commandUpper = command.toUpperCase().trim();
  for (const matcher of matchers) {
    const match = commandUpper.match(matcher[0]);
    if (match) {
      return [matcher[1], matcher[2]];
    }
  }

  if (commandUpper === 'PLI' || commandUpper === 'SYSI') {
    // PLI 和 SYSI 没有参数时使用默认缓冲区大小。
    return defaultSize.slice() as [number, number];
  }
  const commandParts = commandUpper.split(' ');
  let keyword = commandParts[0];
  // 合同详情（CONTD <合同编号>）固定 860×850：左上条款、左下内嵌起草表单，
  // 宽一些才能在 ≥720px 时切成左表单 / 右 JSON 预览两栏。
  // 不带参数的 CONTD 是合同列表，仍用下面表里的尺寸。
  if (keyword === 'CONTD' && commandParts.length > 1) {
    return [860, 850];
  }
  if (keyword === 'XIT' && commandParts.length > 1) {
    keyword = commandParts[1].split('_')[0];
    const xitCommand = xit.get(keyword);
    return xitCommand?.bufferSize;
  }
  return defaultBufferSizes[keyword];
}

export function increaseDefaultBufferSize(
  keyword: string,
  delta: { width?: number; height?: number },
) {
  let size = defaultBufferSizes[keyword];
  if (size === undefined) {
    size = defaultSize.slice() as [number, number];
    defaultBufferSizes[keyword] = size;
  }
  size[0] += delta.width ?? 0;
  size[1] += delta.height ?? 0;
}

const defaultBufferSizes: Record<string, [number, number]> = {
  ADM: [380, 550],
  BBC: [500, 450],
  BLU: [550, 600],
  BS: [610, 300],
  BSC: [550, 620],
  BTF: [570, 700],
  BUI: [500, 400],
  COGC: [500, 580],
  CONT: [600, 400],
  CONTD: [450, 550],
  CONTS: [550, 300],
  CORPARC: [350, 550],
  CORPNP: [450, 430],
  CORPP: [460, 640],
  CX: [550, 600],
  CXL: [600, 180],
  CXM: [625, 300],
  CXOS: [750, 300],
  CXPO: [450, 310],
  FLT: [650, 180],
  GOV: [470, 550],
  HQ: [450, 600],
  INV: [530, 250],
  LEAD: [700, 400],
  LM: [500, 580],
  LMA: [425, 370],
  LMOS: [700, 420],
  LMP: [450, 500],
  MAT: [500, 400],
  MOTS: [600, 450],
  MU: [512, 512],
  NOTS: [425, 625],
  PLI: [450, 600],
  POPI: [550, 300],
  POPID: [460, 500],
  POPR: [515, 400],
  PROD: [400, 500],
  PRODCO: [415, 600],
  PRODQ: [650, 300],
  SFC: [600, 700],
  SHP: [450, 450],
  SHY: [450, 450],
  STEAM: [300, 450],
  STNS: [400, 280],
  SYSI: [600, 600],
  WAR: [400, 580],
  WF: [710, 300],
};
