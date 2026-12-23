/** 包入口：默认导出 `WorldDefinition`，加载器按 `cortico.kind === 'world'` 认它。 */
import { MESH } from './definition.ts';

export default MESH;
export { MESH };
export type { MeshConfigSection } from './config.ts';
