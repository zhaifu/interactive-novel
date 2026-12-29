# 内部指令备份（2026-12-28 重构前）

用户原话：「备份一下直接重构得了」。

本目录是重构前内部指令的完整源码备份：

- `rules-main.ts` — 主线/NTR 共享、写作、续写、靠后执行、去AI化规则（发送量：共享 14246 字 + 写作 447 + 靠后十六块 10139 + 去AI化 2385，续写另带约 1900）
- `rules-idea.ts` — 联想规则（IDEA_SYSTEM 18246 字）
- `rules-ntr.ts` — NTR 专项规则
- `internal-instructions.ts` — 内部指令页拼装
- `rule-overrides.ts` — 用户在内部指令页编辑过的块的覆盖机制

恢复方法：把 `rules-main.ts` / `rules-idea.ts` / `rules-ntr.ts` 拷回
`server/src/` 同名位置（其余两个文件重构未动，需要时同样拷回），重新构建即可。
用户在内部指令页保存过的编辑块存在数据库 `rule_overrides` 表里，重构没有删它们：
重构后的块换了新 id，旧编辑暂时不生效；拷回本备份后旧 id 重新对上，编辑自动恢复生效。
