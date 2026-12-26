package com.sportverify.verify.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sportverify.api.verify.dto.DecisionReasonDTO;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DecisionReasonTranslatorTest {

    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void mergesRepeatedHitsAndDoesNotExposeRawEvidenceDetail() {
        String evidence = "{\"verdict\":\"REJECTED\",\"hits\":["
                + "{\"rule\":\"R1_SPEED\",\"level\":\"HARD\",\"detail\":\"raw-window-average-18.5m/s\"},"
                + "{\"rule\":\"R1_SPEED\",\"level\":\"HARD\",\"detail\":\"raw-window-average-19.2m/s\"},"
                + "{\"rule\":\"R5_OFFROAD\",\"level\":\"SOFT\",\"detail\":\"raw-offroad-ratio-0.62\"}]}";

        List<DecisionReasonDTO> reasons = DecisionReasonTranslator.translate(evidence, mapper);

        assertEquals(2, reasons.size());
        assertEquals("R1_SPEED", reasons.get(0).getRule());
        assertEquals("HARD", reasons.get(0).getLevel());
        assertEquals(2, reasons.get(0).getOccurrences());
        assertEquals("移动速度超出合理范围", reasons.get(0).getTitle());
        assertEquals("偏离可通行路网", reasons.get(1).getTitle());
        assertFalse(reasons.toString().contains("raw-window-average"));
        assertFalse(reasons.toString().contains("raw-offroad-ratio"));
    }

    @Test
    void returnsNoReasonsForPassedEvidenceWithoutHits() {
        assertTrue(DecisionReasonTranslator.translate(
                "{\"verdict\":\"PASSED\",\"hits\":[]}", mapper).isEmpty());
    }

    @Test
    void rejectedEvidenceWithoutHitsFallsBackToPlainReason() {
        List<DecisionReasonDTO> reasons = DecisionReasonTranslator.translate(
                "{\"verdict\":\"REJECTED\",\"hits\":[]}", mapper);

        assertEquals(1, reasons.size());
        assertEquals("UNSPECIFIED", reasons.get(0).getRule());
        assertEquals("未通过运动真实性校验", reasons.get(0).getTitle());
    }

    @Test
    void malformedOrMissingEvidenceIsSafeToRead() {
        assertTrue(DecisionReasonTranslator.translate(null, mapper).isEmpty());
        assertTrue(DecisionReasonTranslator.translate("not-json", mapper).isEmpty());
    }
}
