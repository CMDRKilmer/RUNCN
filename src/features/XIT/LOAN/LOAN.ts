import { createContsTabComponent } from '@src/features/XIT/CONTS/conts-route';

const LoanView = createContsTabComponent('loan');

xit.add({
  command: ['LOAN', 'LOANS'],
  name: '贷款合同',
  description: '已整合至合同中心（XIT CONTS），保留旧命令直达贷款合同页。',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => LoanView,
});
