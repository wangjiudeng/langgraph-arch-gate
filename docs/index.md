# 项目知识库（wiki 首页）

> 这是给人和 agent 共用的目录页。agent 先读这里拿结构，再去具体页面拿证据——
> 直接对着整库提问，答案更糊也更贵。

## 设计类

- [architecture.md](architecture.md) — v1 架构：图结构、五个关键设计决策、已知边界
- [architecture-v2.md](architecture-v2.md) — v2：Query 九段生命周期、路由、记忆分层、SSE 协议、API 契约
- [memory-v3.md](memory-v3.md) — 记忆 v3：三层生命周期、写入门槛、版本化冲突消解、命中率指标
- [rag-and-kg.md](rag-and-kg.md) — 知识层选型：原文/索引怎么存、七段检索链路、RAG vs KG vs LLM Wiki

## 运行类

- [plan.md](plan.md) — 闸门通过后落盘的唯一执行依据（运行时生成，不随仓库更新）

## 约定

1. 一页一个主题，页面之间用相对链接互相引；
2. 改结论先改页，再改代码——页面是唯一事实源；
3. 过期内容标 `（已废弃）`，不要删掉留白，否则历史推演断链。
