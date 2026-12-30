import PlanPurchaseActWindow from './PlanPurchaseActWindow.vue';
import PlanSupplyActWindow from './PlanSupplyActWindow.vue';

function windowTitle(label: string, parameters: string[]) {
  return parameters[0] ? `${label} - ${parameters[0]}` : label;
}

xit.add({
  command: 'GOUCAI',
  name: parameters => windowTitle('购材 ACT', parameters),
  description: '在独立窗口中生成基地计划的建材采购 ACT。',
  component: () => PlanPurchaseActWindow,
  bufferSize: [600, 800],
});

xit.add({
  command: 'BUJI',
  name: parameters => windowTitle('补给 ACT', parameters),
  description: '在独立窗口中生成基地计划的初始或净补给 ACT。',
  component: () => PlanSupplyActWindow,
  bufferSize: [600, 800],
});
