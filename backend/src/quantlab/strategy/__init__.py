"""Strategies: several signals, combined, with execution criteria attached.

The unit a user actually onboards. ``signals`` says what fires, ``execution``
says what a firing does, and this package is the contract between them.
"""

from __future__ import annotations

from quantlab.strategy.compose import CompositionStats, compose
from quantlab.strategy.spec import (
    COMBINE_LOGIC,
    RANKING_FEATURES,
    RankingSpec,
    StrategyComponent,
    StrategySpec,
    StrategyValidationError,
    opening_rebalance,
    promote_legacy,
)
from quantlab.strategy.templates import TEMPLATE_IDS, catalogue, template

__all__ = [
    "COMBINE_LOGIC",
    "RANKING_FEATURES",
    "TEMPLATE_IDS",
    "CompositionStats",
    "RankingSpec",
    "StrategyComponent",
    "StrategySpec",
    "StrategyValidationError",
    "catalogue",
    "compose",
    "opening_rebalance",
    "promote_legacy",
    "template",
]
