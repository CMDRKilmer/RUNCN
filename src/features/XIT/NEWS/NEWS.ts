import NEWS from '@src/features/XIT/NEWS/NEWS.vue';

xit.add({
  command: 'NEWS',
  name: '更新公告',
  description: '展示扩展插件当前版本及往期仓库发布更新内容。',
  component: () => NEWS,
  bufferSize: [580, 520],
});
