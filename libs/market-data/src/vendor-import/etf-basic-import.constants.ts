import { EtfAssetClass } from '@app/shared-data';

export const ETF_BASIC_IMPORT_ERROR_NAME = 'EtfBasicImportError';

export const ETF_BASIC_FIELD_NAMES = Object.freeze({
  TS_CODE: 'ts_code',
  CSNAME: 'csname',
  CNAME: 'cname',
  ETF_TYPE: 'etf_type',
  INDEX_CODE: 'index_code',
  INDEX_NAME: 'index_name',
  LIST_STATUS: 'list_status',
  MGR_NAME: 'mgr_name',
  CUSTOD_NAME: 'custod_name',
} as const);

export const ETF_BASIC_REQUIRED_COLUMNS = [
  'ts_code',
  'cname',
  'etf_type',
  'list_date',
  'setup_date',
] as const;

export const ETF_BASIC_OPTIONAL_COLUMNS = [
  'csname',
  'extname',
  'index_code',
  'index_name',
  'list_status',
  'exchange',
  'mgr_name',
  'custod_name',
  'mgt_fee',
] as const;

export const ETF_BASIC_NAT_LITERALS: ReadonlySet<string> = new Set([
  '',
  'NAT',
  'NAN',
  'NONE',
  'NULL',
]);

export const ETF_BASIC_FIELD_LIMITS = Object.freeze({
  TS_CODE_MAX_LEN: 20,
  CSNAME_MAX_LEN: 64,
  CNAME_MAX_LEN: 128,
  ETF_TYPE_MAX_LEN: 32,
  TRACKING_INDEX_CODE_MAX_LEN: 128,
  TRACKING_INDEX_NAME_MAX_LEN: 128,
  THEME_GROUP_MAX_LEN: 64,
  LIST_STATUS_MAX_LEN: 16,
  EXCHANGE_MAX_LEN: 16,
  MGR_NAME_MAX_LEN: 128,
  CUSTOD_NAME_MAX_LEN: 128,
  MGT_FEE_DECIMALS: 4,
} as const);

export const ETF_TRACKING_INDEX_NAME_PREFIX = 'NAME:';

export const ETF_EXCHANGES = Object.freeze({
  SH: 'SH',
  SZ: 'SZ',
} as const);

export const ETF_EXCHANGE_SUFFIXES = Object.freeze({
  SH: '.SH',
  SZ: '.SZ',
} as const);

export const ETF_RAW_TYPES = Object.freeze({
  EQUITY: '股票型',
  BOND: '债券型',
  MONEY: '货币型',
  OTHER: '其他',
} as const);

export const ETF_THEME_GROUPS = Object.freeze({
  SEMI_TECH: 'SEMI_TECH',
  AI_SOFTWARE: 'AI_SOFTWARE',
  COMM_TELECOM: 'COMM_TELECOM',
  ROBOT_AUTO: 'ROBOT_AUTO',
  NEW_ENERGY: 'NEW_ENERGY',
  BROKER_FIN: 'BROKER_FIN',
  PHARMA_HEALTH: 'PHARMA_HEALTH',
  CONSUMER: 'CONSUMER',
  DEFENSE_AERO: 'DEFENSE_AERO',
  CYCLICAL_RESOURCE: 'CYCLICAL_RESOURCE',
  INFRA_UTILITY: 'INFRA_UTILITY',
  DIVIDEND_VALUE: 'DIVIDEND_VALUE',
  BROAD_INDEX: 'BROAD_INDEX',
  CROSS_BORDER: 'CROSS_BORDER',
  FIXED_INCOME: 'FIXED_INCOME',
  MONEY_MARKET: 'MONEY_MARKET',
  COMMODITY: 'COMMODITY',
  OTHER: 'OTHER',
} as const);

export type EtfThemeGroup =
  (typeof ETF_THEME_GROUPS)[keyof typeof ETF_THEME_GROUPS];

export const ETF_DATE_FORMATS = Object.freeze({
  DECIMAL_RADIX: 10,
  YEAR_PAD_WIDTH: 4,
  TWO_DIGIT_PAD_WIDTH: 2,
  PAD_ZERO: '0',
  MIN_COMPACT_DATE_INT: 19_900_101,
  MAX_COMPACT_DATE_INT: 29_991_231,
  COMPACT_DATE_PATTERN: /^(\d{4})(\d{2})(\d{2})$/,
  ISO_OR_DATETIME_PATTERN:
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}:\d{2})?$/,
} as const);

export const ETF_MGR_CORPORATE_SUFFIX_PATTERN =
  /(?:基金管理股份有限公司|基金管理有限责任公司|基金管理有限公司|资产管理股份有限公司|资产管理有限公司|证券股份有限公司|股份有限公司|有限责任公司|有限公司)$/u;

export const ETF_MGR_ALIAS_MAP: ReadonlyMap<string, readonly string[]> =
  new Map([
    ['上海东方证券', ['东方红', '东证资管']],
    ['上海海通证券', ['海通']],
    ['国泰君安证券', ['国泰君安']],
    ['西藏东财', ['西藏东财', '东财']],
    ['兴证全球', ['兴证全球', '兴全']],
    ['摩根基金管理(中国)', ['摩根', '上投摩根']],
    ['摩根士丹利', ['摩根士丹利', '大摩']],
  ]);

/**
 * Ordered longest-first so compound manager names (e.g. `国泰君安`, `华泰柏瑞`)
 * strip cleanly before shorter prefixes (`国泰`, `华泰`).
 */
export const ETF_MANAGER_SHORT_PREFIXES: readonly string[] = [
  '新疆前海联合',
  '国海富兰克林',
  '摩根士丹利',
  '光大保德信',
  '交银施罗德',
  '国泰君安',
  '工银瑞信',
  '景顺长城',
  '华泰柏瑞',
  '华泰紫金',
  '华泰保兴',
  '方正富邦',
  '民生加银',
  '中信保诚',
  '中信建投',
  '前海开源',
  '申万菱信',
  '浦银安盛',
  '国投瑞银',
  '国寿安保',
  '兴证全球',
  '上投摩根',
  '农银汇理',
  '圆信永丰',
  '红土创新',
  '创金合信',
  '泰达宏利',
  '西藏东财',
  '华润元大',
  '渤海汇金',
  '弘毅远方',
  '北信瑞丰',
  '信达澳亚',
  '恒生前海',
  '国开泰富',
  '中科沃土',
  '山西证券',
  '财通资管',
  '广发资管',
  '海通资管',
  '中银国际',
  '招商资管',
  '华宸未来',
  '合煦智远',
  '西部利得',
  '东方红',
  '易方达',
  '汇添富',
  '海富通',
  '国联安',
  '贝莱德',
  '路博迈',
  '施罗德',
  '中航',
  '华夏',
  '南方',
  '嘉实',
  '广发',
  '博时',
  '富国',
  '华安',
  '国泰',
  '招商',
  '银华',
  '天弘',
  '鹏华',
  '建信',
  '兴业',
  '兴全',
  '兴银',
  '中欧',
  '中银',
  '华宝',
  '万家',
  '平安',
  '泰康',
  '大成',
  '东财',
  '永赢',
  '摩根',
  '融通',
  '诺安',
  '长盛',
  '长城',
  '华商',
  '中金',
  '东吴',
  '中融',
  '泓德',
  '英大',
  '朱雀',
  '泉果',
  '达诚',
  '东兴',
  '财通',
  '太平',
  '鑫元',
  '浙商',
  '泰信',
  '诺德',
  '安信',
  '中加',
  '中邮',
  '富达',
  '宏利',
  '国金',
  '华西',
  '中泰',
  '联博',
  '苏新',
  '东海',
  '江信',
  '凯石',
  '恒越',
  '淳厚',
  '博道',
  '明亚',
  '汇泉',
  '尚正',
  '百嘉',
  '兴合',
  '易米',
  '瑞达',
  '同泰',
  '蜂巢',
  '湘财',
  '格林',
  '南华',
  '惠升',
  '德邦',
  '新沃',
  '金鹰',
  '宝盈',
  '信诚',
  '益民',
  '华富',
  '金信',
  '九泰',
  '先锋',
  '国联',
  '国都',
  '中海',
  '长安',
  '上银',
  '人保',
  '中信',
  '工银',
  '银河',
  '华泰',
  '光大',
  '交银',
  '申万',
  '国投',
  '农银',
  '浦银',
  '方正',
  '民生',
];

export const ETF_CNAME_INLINE_NOISE_PATTERN =
  /(?:[（(](?:QDII|退市|LOF|场内)[)）])/giu;

export const ETF_CNAME_TRAILING_SUFFIX_PATTERN =
  /(?:交易型开放式指数证券投资基金(?:联接)?|交易型开放式指数基金|交易型开放式证券投资基金|开放式指数证券投资基金|指数证券投资基金|证券投资基金|发起式|ETF|[（(](?:QDII|退市|LOF|场内|A|C|E)[)）]|-[ACE])$/iu;

export const ETF_MULTI_WHITESPACE_PATTERN = /\s+/gu;

export const ETF_CROSS_BORDER_PATTERN =
  /(?:QDII|港股|恒生|香港|H股|红筹|沪港深|深港|标普|纳斯达克|纳指|道琼斯|罗素|日经|东证|德国|法国|欧洲|英国|沙特|印度|越南|东南亚|新加坡|亚太|海外|中概|美国|美股|韩国|台湾|巴西|跨境|全球|南方东英|大和|野村|三菱)/iu;

export const ETF_BROAD_INDEX_PATTERN =
  /(?:沪深300|中证500|中证800|中证1000|中证2000|中证100|中证50|中证A500|中证A100|中证A50|中证全指|上证50|上证180|上证380|上证580|上证指数|上证综指|上证综合|深证100|深证50|深证300|深证成指|中小100|创业板|科创50|科创100|科创200|科创综指|科创板综合|科创板50|科创板100|科创板200|科创创业50|双创50|北证50|国证2000|国证1000|巨潮100|MSCI中国A|富时中国A50|新华富时A50)/iu;

export const ETF_SECTOR_QUALIFIER_PATTERN =
  /(?:医药|医疗|卫生|生物|创新药|中药|疫苗|芯片|半导体|集成电路|光刻|算力|信息|科技|电子|消费电子|人工智能|AI|软件|云计算|大数据|信创|计算机|数字经济|游戏|传媒|通信|5G|电信|物联网|证券|券商|金融|银行|保险|地产|房地产|消费|白酒|食品|饮料|家电|旅游|酒店|农业|畜牧|养殖|新能源|光伏|储能|电池|锂电|风电|绿电|电力|碳中和|氢能|核电|电网|汽车|智能车|电动车|机器人|机床|工业母机|机械|装备|军工|国防|航天|航空|低空|卫星|有色|金属|煤炭|钢铁|石油|石化|油气|化工|稀土|黄金|矿业|资源|能源|材料|基建|建筑|公用|交运|物流|环保|国企|央企|一带一路|红利|股息|低波|价值|自由现金流|现金流|ESG)/iu;

export const ETF_SECTOR_THEME_RULES: readonly (readonly [
  RegExp,
  EtfThemeGroup,
])[] = [
  [
    /(?:半导体|芯片|集成电路|光刻|半导体材料|消费电子|电子|光学光电子|信创|科创信息|信息技术|信息安全|科技龙头)/iu,
    ETF_THEME_GROUPS.SEMI_TECH,
  ],
  [
    /(?:人工智能|AI|算力|软件|云计算|大数据|计算机|数字经济|金融科技|游戏|传媒|影视|动漫|文娱|元宇宙)/iu,
    ETF_THEME_GROUPS.AI_SOFTWARE,
  ],
  [/(?:通信|5G|电信|物联网|卫星通信|光通信)/iu, ETF_THEME_GROUPS.COMM_TELECOM],
  [
    /(?:机器人|人形机器人|智能汽车|新能源汽车|新能源车|电动车|汽车|智能驾驶|无人驾驶|工业母机|机床|工程机械|机械|高端装备|专精特新)/iu,
    ETF_THEME_GROUPS.ROBOT_AUTO,
  ],
  [
    /(?:新能源|光伏|储能|锂电池|电池|风电|绿电|电力|碳中和|氢能|核电|特高压|电网|充电桩)/iu,
    ETF_THEME_GROUPS.NEW_ENERGY,
  ],
  [
    /(?:证券|券商|非银|金融|银行|保险|地产|房地产)/iu,
    ETF_THEME_GROUPS.BROKER_FIN,
  ],
  [
    /(?:医药|医疗|卫生|生物|创新药|中药|疫苗|医疗器械|医美|健康|养老)/iu,
    ETF_THEME_GROUPS.PHARMA_HEALTH,
  ],
  [
    /(?:消费|白酒|酒|食品|饮料|家电|旅游|酒店|餐饮|零售|商贸|纺织|服装|农业|畜牧|养殖|猪肉|农牧|必选消费|可选消费)/iu,
    ETF_THEME_GROUPS.CONSUMER,
  ],
  [
    /(?:军工|国防|航天|航空|航母|低空经济|大飞机|卫星)/iu,
    ETF_THEME_GROUPS.DEFENSE_AERO,
  ],
  [
    /(?:有色|金属|煤炭|钢铁|石油|石化|油气|化工|稀土|锂矿|黄金股|矿业|资源|能源|原材料|材料|建材|水泥|工业金属)/iu,
    ETF_THEME_GROUPS.CYCLICAL_RESOURCE,
  ],
  [
    /(?:基建|建筑|公用事业|交运|交通|物流|航运|港口|航空机场|高铁|一带一路|国企|央企|环保)/iu,
    ETF_THEME_GROUPS.INFRA_UTILITY,
  ],
  [
    /(?:红利|股息|低波|价值|自由现金流|现金流)/iu,
    ETF_THEME_GROUPS.DIVIDEND_VALUE,
  ],
];

export const ETF_NON_SECTOR_THEME_BY_ASSET_CLASS: Readonly<
  Record<EtfAssetClass, EtfThemeGroup>
> = Object.freeze({
  [EtfAssetClass.SECTOR_ETF]: ETF_THEME_GROUPS.OTHER,
  [EtfAssetClass.BROAD_ETF]: ETF_THEME_GROUPS.BROAD_INDEX,
  [EtfAssetClass.CROSS_BORDER_ETF]: ETF_THEME_GROUPS.CROSS_BORDER,
  [EtfAssetClass.BOND_ETF]: ETF_THEME_GROUPS.FIXED_INCOME,
  [EtfAssetClass.MONEY_ETF]: ETF_THEME_GROUPS.MONEY_MARKET,
  [EtfAssetClass.COMMODITY_ETF]: ETF_THEME_GROUPS.COMMODITY,
  [EtfAssetClass.OTHER_ETF]: ETF_THEME_GROUPS.OTHER,
});
