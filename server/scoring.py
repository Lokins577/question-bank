"""判分逻辑：客观题本地比对，返回可下发前端的复盘数据结构。"""
from __future__ import annotations

from typing import Any


def points_for(difficulty: float) -> int:
    return max(2, round(10 + (1 - float(difficulty or 0.85)) * 20))


def grade(questions: list[dict[str, Any]], answers: dict[str, str]) -> dict[str, Any]:
    """questions 必须带 answer / explanation / score（服务端权威数据）。

    answers: {qid: "A"}
    """
    detail = []
    correct = 0
    score = 0
    combo = 0
    combo_max = 0

    for question in questions:
        qid = question["id"]
        chosen = str(answers.get(qid) or "").strip().upper()
        right = str(question.get("answer") or "").strip().upper()
        ok = bool(chosen) and chosen == right
        base = int(question.get("score") or points_for(question.get("difficulty", 0.85)))
        earned = 0

        if ok:
            correct += 1
            combo += 1
            combo_max = max(combo_max, combo)
            combo_bonus = min(combo - 1, 5) * 2
            earned = base + combo_bonus
            score += earned
        else:
            combo = 0

        detail.append(
            {
                "qid": qid,
                "number": question.get("number"),
                "userAnswer": chosen,
                "correctAnswer": right,
                "isCorrect": ok,
                "score": earned,
                "baseScore": base,
                "explanation": question.get("explanation") or "",
                "knowledge": question.get("knowledge") or [],
            }
        )

    total = len(questions)
    return {
        "score": score,
        "correct": correct,
        "total": total,
        "accuracy": round(correct / total * 100) if total else 0,
        "comboMax": combo_max,
        "detail": detail,
    }


def check_one(question: dict[str, Any], chosen: str) -> dict[str, Any]:
    """单题即时反馈（训练模式用），只暴露这一题的答案与解析。"""
    chosen = str(chosen or "").strip().upper()
    right = str(question.get("answer") or "").strip().upper()
    return {
        "qid": question["id"],
        "isCorrect": bool(chosen) and chosen == right,
        "userAnswer": chosen,
        "correctAnswer": right,
        "explanation": question.get("explanation") or "",
        "knowledge": question.get("knowledge") or [],
        "score": int(question.get("score") or points_for(question.get("difficulty", 0.85))),
    }
