import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const HaulView = createContsTabComponent('haul');

xit.add({
  command: ['HAUL', 'HAULS'],
  name: '运输合同',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达运输合同页。',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => HaulView,
});
