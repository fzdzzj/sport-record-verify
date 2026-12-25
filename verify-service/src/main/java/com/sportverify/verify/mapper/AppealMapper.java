package com.sportverify.verify.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.sportverify.verify.entity.Appeal;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * 申诉单 Mapper（verify_db.appeal）。
 */
public interface AppealMapper extends BaseMapper<Appeal> {

    /**
     * 管理员终判（乐观锁：仅 PENDING 可流转，影响 0 行时调用方重读已生效结论）。
     */
    @Update("UPDATE appeal SET status = #{toStatus}, operator = #{operator}, " +
            "recheck_result = #{recheckResult}, reviewed_at = NOW() " +
            "WHERE id = #{id} AND status = #{fromStatus}")
    int updateStatus(@Param("id") Long id,
                     @Param("fromStatus") Integer fromStatus,
                     @Param("toStatus") Integer toStatus,
                     @Param("operator") String operator,
                     @Param("recheckResult") String recheckResult);

    /** 倒序扫描终判行，翻页后也能核对较早的未同步记录。 */
    @Select("SELECT * FROM appeal WHERE status IN (1, 2) AND id < #{beforeId} ORDER BY id DESC LIMIT #{limit}")
    List<Appeal> selectFinalizedBatch(@Param("beforeId") long beforeId, @Param("limit") int limit);
}
