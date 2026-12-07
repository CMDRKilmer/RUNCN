import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const ContgenView = createContsTabComponent('draft');

xit.add({
  command: ['CONTGEN', 'CGEN'],
  name: '合同 JSON 生成器',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达起草合同页。',
  bufferSize: [860, 620],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => ContgenView,
});
