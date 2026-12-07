import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const ContffView = createContsTabComponent('faction');

xit.add({
  command: ['CONTFF'],
  name: '派系合同',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达派系合同页。',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => ContffView,
});
