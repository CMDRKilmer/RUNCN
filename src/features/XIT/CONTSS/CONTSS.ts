import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const ContssView = createContsTabComponent('overview');

xit.add({
  command: ['CONTSS'],
  name: '合同总览(增强)',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达总览页。',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => ContssView,
});
