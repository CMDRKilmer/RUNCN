import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const ContcView = createContsTabComponent('conditions');

xit.add({
  command: ['CONTC'],
  name: '待处理合同条件',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达待办条件页。',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => ContcView,
});
