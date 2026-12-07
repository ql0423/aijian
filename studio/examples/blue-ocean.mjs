// 生成《大海为什么是蓝色的》讲解参数并交给模板会话
const BASE = process.env.AIJIAN_BASE ?? 'http://127.0.0.1:7717';
const ID = process.argv[2];

const SEGMENTS = [
  {
    id: 'seg-definition',
    start: 0,
    end: 9,
    title: '海水的蓝，先要分清两件事',
    family: 'definition',
    recipe: {
      title: '海水的蓝，先要分清两件事',
      items: [
        { id: 'open-ocean', label: '开阔深海', text: '几乎没有悬浮物，颜色由水本身决定，是深蓝。' },
        { id: 'coastal', label: '浑浊近岸', text: '泥沙和藻类把光散成绿或黄，颜色就不只由水决定。' },
      ],
    },
    claimIds: ['claim-open-vs-coast'],
    explanation: {
      visibleChange: '同一片海分成两个对象：清澈深海与浑浊近岸。',
      viewerInference: '海水的颜色并不唯一，先要问水里除了水还有什么。',
    },
  },
  {
    id: 'seg-filter',
    start: 9,
    end: 19,
    title: '水是一层滤光片',
    family: 'causal',
    recipe: {
      title: '水是一层滤光片',
      items: [
        { id: 'sun', label: '太阳白光' },
        { id: 'water', label: '水分子' },
        { id: 'eye', label: '我们的眼睛' },
      ],
      links: [
        { from: 'sun', to: 'water', kind: 'causes', label: '长波先被吸收' },
        { from: 'water', to: 'eye', kind: 'causes', label: '短波被散射出去' },
      ],
      note: '吸收是主因，散射让蓝光更容易进入观察者眼里。',
    },
    claimIds: ['claim-absorption'],
    explanation: {
      visibleChange: '白光进入水体，长波一路被吸收，短波被散射出去。',
      viewerInference: '我们看到的不是水染了色，而是被水筛过之后剩下的那部分光。',
    },
  },
  {
    id: 'seg-depth',
    start: 19,
    end: 30,
    title: '不同颜色的光，走的路不一样远',
    family: 'data-line',
    recipe: {
      title: '不同颜色的光，走的路不一样远',
      items: [
        { id: 'p450', label: '450nm 蓝', x: 450, value: 60, unit: '%' },
        { id: 'p500', label: '500nm 青', x: 500, value: 45, unit: '%' },
        { id: 'p550', label: '550nm 绿', x: 550, value: 30, unit: '%' },
        { id: 'p600', label: '600nm 橙', x: 600, value: 12, unit: '%' },
        { id: 'p650', label: '650nm 红', x: 650, value: 5, unit: '%' },
      ],
      note: '示意数值：表示同一深度下不同波长剩下的光量趋势，不用于工程计算。',
    },
    claimIds: ['claim-wavelength'],
    explanation: {
      visibleChange: '横轴换成真实波长，读数从左到右一路下降。',
      viewerInference: '蓝光能走到更深的地方，红光几米之内就基本消失。',
    },
  },
  {
    id: 'seg-process',
    start: 30,
    end: 40,
    title: '一束阳光进海里的四步',
    family: 'process',
    recipe: {
      title: '一束阳光进海里的四步',
      items: [
        { id: 'enter', label: '进入水面' },
        { id: 'absorb', label: '长波被吸收' },
        { id: 'scatter', label: '短波被散射' },
        { id: 'back', label: '进入眼睛' },
      ],
    },
    claimIds: ['claim-absorption'],
    explanation: {
      visibleChange: '四个步骤按顺序点亮，一步接一步。',
      viewerInference: '蓝色不是瞬间出现的，它是这四步走完之后的结果。',
    },
  },
  {
    id: 'seg-violet',
    start: 40,
    end: 50,
    title: '既然是短波，为什么不是紫色',
    family: 'definition',
    recipe: {
      title: '既然是短波，为什么不是紫色',
      items: [
        { id: 'sunlight', label: '阳光里的紫光本就更少', text: '阳光里的紫光本来就少。' },
        { id: 'eye', label: '人眼对紫不敏感', text: '人眼对紫不敏感，蓝更显眼。' },
      ],
    },
    claimIds: ['claim-violet'],
    explanation: {
      visibleChange: '两个原因并列摆出，各自说明一段。',
      viewerInference: '“短波”只是必要条件，还差能量和人眼这两个条件。',
    },
  },
  {
    id: 'seg-recap',
    start: 50,
    end: 56,
    title: '三句话收住',
    family: 'recap',
    recipe: {
      title: '三句话收住',
      items: [
        { id: 'r1', label: '水先筛了一遍', text: '红光橙光被吸收得快，蓝光留得久。' },
        { id: 'r2', label: '剩下的光散射出来', text: '散进眼里的是蓝，海看起来就是蓝的。' },
        { id: 'r3', label: '悬浮物会改结果', text: '近岸偏绿是杂质。' },
      ],
    },
    claimIds: ['claim-absorption', 'claim-open-vs-coast'],
    explanation: {
      visibleChange: '三条结论依次落位，收束到开头的两个对象。',
      viewerInference: '海的颜色是水、光、杂质三者共同的结果。',
    },
  },
];

const CAPTIONS = [
  { id: 'cap-1', start: 0, end: 9, text: '同样是海，深海的蓝和近岸的绿，其实是两件事。' },
  { id: 'cap-2', start: 9, end: 19, text: '水像一层滤光片，先把红光橙光吃掉，把蓝光留下来。' },
  { id: 'cap-3', start: 19, end: 30, text: '蓝光能走到几十米深，红光几米就没了。' },
  { id: 'cap-4', start: 30, end: 40, text: '进入水面、长波被吸收、短波被散射、最后进入眼睛。' },
  { id: 'cap-5', start: 40, end: 50, text: '紫光更短，但阳光里本来就少，人眼也不敏感。' },
  { id: 'cap-6', start: 50, end: 56, text: '所以海是蓝的：水筛过一遍，剩下的蓝散射进眼睛。' },
];

const params = {
  creationProfile: 'knowledge-story/1',
  title: '大海为什么是蓝色的',
  script: CAPTIONS.map((c) => c.text).join(''),
  durationSeconds: 56,
  layout: 'landscape',
  language: 'zh-CN',
  fps: 30,
  claims: [
    { id: 'claim-open-vs-coast', text: '开阔大洋呈深蓝，近岸水因泥沙与藻类常呈绿或黄。', kind: 'fact', evidenceRefs: ['src-noaa', 'src-whoi'] },
    { id: 'claim-absorption', text: '水对长波（红橙）吸收强、对短波（蓝）吸收弱，蓝光被散射后进入观察者。', kind: 'fact', evidenceRefs: ['src-noaa', 'src-scripps'] },
    { id: 'claim-wavelength', text: '不同波长的光穿透深度不同，450–500nm 的蓝青光能到得最深。', kind: 'fact', evidenceRefs: ['src-whoi', 'src-scripps'] },
    { id: 'claim-violet', text: '紫光散射更强，但阳光中紫光能量偏低且人眼不敏感，所以主色仍是蓝。', kind: 'fact', evidenceRefs: ['src-scripps'] },
  ],
  sources: [
    { id: 'src-noaa', label: 'NOAA — Why is the ocean blue?', url: 'https://oceanservice.noaa.gov/facts/oceanblue.html', note: '水像滤光片，吸收红光留下蓝光' },
    { id: 'src-whoi', label: 'WHOI — Why is the ocean blue?', url: 'https://www.whoi.edu/ocean-learning-hub/ocean-facts/why-is-the-ocean-blue/', note: '长波先被吸收，蓝紫穿透最深' },
    { id: 'src-scripps', label: 'Scripps — Voyager: Why is the ocean blue?', url: 'https://scripps.ucsd.edu/news/voyager-why-ocean-blue', note: '散射出海面的光以蓝为主' },
  ],
  captions: CAPTIONS,
  segments: SEGMENTS,
  audio: { narration: { mode: 'none' }, music: { mode: 'none' } },
  presenter: { mode: 'none' },
};

const res = await fetch(`${BASE}/api/template/${ID}/params`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ params }),
});
console.log('params:', res.status, (await res.json()).message ?? '');
