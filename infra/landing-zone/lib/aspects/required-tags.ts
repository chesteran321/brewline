import { Annotations, AspectPriority, Aspects, CfnResource, IAspect, TagManager, Tags } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';
import { REQUIRED_TAG_KEYS } from '../config';

/**
 * 套用標籤規範（docs/02 §6）。
 * Apply the tagging policy.
 *
 * 為什麼不直接 import infra/app 的 RequiredTagsChecker：兩個 app 是不同的 npm package，
 * 跨 package import 會載入第二份 aws-cdk-lib，`instanceof` 檢查會失效。這裡沒有資料資源
 * （不需要 data-class），所以只保留必填標籤這一段。
 * Why not import infra/app's checker: the apps are separate npm packages, and a cross-package import
 * loads a second aws-cdk-lib copy, which breaks `instanceof`. No data resources here, so only the
 * required-tags part is kept.
 */
export function applyStandardTags(scope: IConstruct, props: { env: string; module: string }): void {
  Tags.of(scope).add('project', 'brewline');
  Tags.of(scope).add('env', props.env);
  Tags.of(scope).add('module', props.module);
  Tags.of(scope).add('owner', 'chester');
}

/**
 * 唯讀檢查：可貼標籤的資源缺少必填標籤 → synth 報錯（READONLY 優先序，在 Tags 之後執行）。
 * Read-only check: a taggable resource missing a required tag fails synth.
 */
export class RequiredTagsChecker implements IAspect {
  public visit(node: IConstruct): void {
    if (!(node instanceof CfnResource) || !TagManager.isTaggable(node)) {
      return;
    }
    const tags = node.tags.tagValues();
    const missing = REQUIRED_TAG_KEYS.filter((key) => !(key in tags));
    if (missing.length > 0) {
      Annotations.of(node).addError(`Missing required tags: ${missing.join(', ')}`);
    }
  }

  public static attach(scope: IConstruct): void {
    Aspects.of(scope).add(new RequiredTagsChecker(), { priority: AspectPriority.READONLY });
  }
}
